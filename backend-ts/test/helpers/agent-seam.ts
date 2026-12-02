// Highest-level public test seam over createApp(deps) for embedded Agent tests.
// Provides deterministic Promise gates (no setTimeout races), a scripted
// LlmClient with immutable deep-copied request snapshots and continuation queue,
// blocking companion tool handlers, SSE block parsing, and real SQLite/Memory wiring.

import type { Hono } from "hono";
import {
  MemoryAgentRunStore,
  normalizeConfig,
  type AgentRunStore,
  type ChatMessage,
  type ChatRequest,
  type ConfigStore,
  type FinishReason,
  type LlmClient,
  type LlmStreamEvent,
  type LlmToolSpec,
  type LlmUsage,
  type ParsedToolCall,
  type ReasoningEffort,
  type StoredConfig,
  type ToolDeps,
  type ToolHandler,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../../src/agent-store";
import { createApp, type AppDeps, type AppEnv } from "../../src/app";
import { ConfigRuntime } from "../../src/routes/config";
import { SqliteCoreStore } from "../../src/store";

let nextSeamCallId = 0;

function allocateCallId(): string {
  nextSeamCallId += 1;
  return `call_seam_${nextSeamCallId}`;
}

function createAbortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

export interface SeamGate {
  readonly promise: Promise<void>;
  open: () => void;
  isOpened: () => boolean;
  waitEntered: () => Promise<void>;
  waitWithAbort: (signal?: AbortSignal) => Promise<void>;
}

/** Deterministic async gate with zero setTimeout races and AbortSignal awareness. */
export function createGate(): SeamGate {
  let opened = false;
  let entered = false;
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  let resolveEntered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    resolveEntered = resolve;
  });
  const waiters = new Set<() => void>();

  const markEntered = () => {
    if (entered) return;
    entered = true;
    resolveEntered();
  };

  const open = () => {
    if (opened) return;
    opened = true;
    resolvePromise();
    for (const wake of waiters) wake();
    waiters.clear();
  };

  const waitWithAbort = async (signal?: AbortSignal): Promise<void> => {
    markEntered();
    if (signal?.aborted) throw createAbortError();
    if (opened) return;
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        waiters.delete(onOpen);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        waiters.delete(onOpen);
        reject(createAbortError());
      };
      waiters.add(onOpen);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  return {
    promise,
    open,
    isOpened: () => opened,
    waitEntered: () => enteredPromise,
    waitWithAbort,
  };
}

export interface ScriptedToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  arguments?: string;
}

export interface ScriptedTurn {
  text?: string;
  thinking?: string;
  deltas?: string[];
  calls?: ScriptedToolCall[];
  gate?: SeamGate;
  finishReason?: FinishReason;
  error?: string;
  errorStatus?: number;
  usage?: Partial<LlmUsage>;
}

export interface ScriptedLlmSnapshot {
  messages: ChatMessage[];
  tools: LlmToolSpec[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface ScriptedLlm extends LlmClient {
  readonly seen: ScriptedLlmSnapshot[];
  pushTurns: (...turns: ScriptedTurn[]) => void;
}

function abortedResult(provider: string, model: string): LlmStreamEvent {
  return {
    type: "done",
    result: {
      provider,
      model,
      content: "",
      reasoning: "",
      toolCalls: [],
      finishReason: "aborted",
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: false },
    },
  };
}

function splitChunks(text: string): string[] {
  if (!text) return [];
  if (text.length <= 2) return [text];
  return [text.slice(0, 2), text.slice(2)];
}

/**
 * Scripted LlmClient with immutable deep-copied snapshots, global unique callIds,
 * AbortSignal-aware turn gates, and a mutable continuation queue.
 */
export function createScriptedLlm(
  initialTurns: ScriptedTurn[] = [],
  options: { provider?: string; model?: string } = {},
): ScriptedLlm {
  const provider = options.provider ?? "fake";
  const model = options.model ?? "fake-1";
  const queue = [...initialTurns];
  const snapshots: ScriptedLlmSnapshot[] = [];

  return {
    provider,
    model,
    get seen(): ScriptedLlmSnapshot[] {
      return snapshots.map((item) => structuredClone(item));
    },
    pushTurns(...turns: ScriptedTurn[]) {
      queue.push(...turns);
    },
    async chat() {
      const turn = queue.shift();
      return turn?.text ?? null;
    },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      snapshots.push(
        structuredClone({
          messages: request.messages,
          tools: request.tools ?? [],
          model: request.model,
          reasoningEffort: request.reasoningEffort,
        }),
      );

      const turn = queue.shift() ?? { text: "（没有更多脚本）" };
      const effectiveModel = request.model || model;

      if (turn.gate) {
        try {
          await turn.gate.waitWithAbort(request.signal);
        } catch (cause) {
          if (request.signal?.aborted || (cause instanceof Error && cause.name === "AbortError")) {
            yield abortedResult(provider, effectiveModel);
            return;
          }
          throw cause;
        }
      }

      if (request.signal?.aborted) {
        yield abortedResult(provider, effectiveModel);
        return;
      }

      if (turn.thinking) {
        for (const piece of splitChunks(turn.thinking)) {
          yield { type: "thinking_delta", text: piece };
        }
      }

      const text = turn.text ?? (turn.deltas ? turn.deltas.join("") : "");
      const textChunks = turn.deltas ?? splitChunks(text);
      for (const piece of textChunks) {
        if (piece) yield { type: "text_delta", text: piece };
      }

      const toolCalls: ParsedToolCall[] = (turn.calls ?? []).map((call) => {
        const id = call.id || allocateCallId();
        const rawArgs = call.arguments ?? JSON.stringify(call.args ?? {});
        return {
          id,
          name: call.name,
          arguments: rawArgs,
          args: call.args ?? {},
        };
      });

      for (let index = 0; index < toolCalls.length; index += 1) {
        const call = toolCalls[index];
        yield {
          type: "tool_call_delta",
          index,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        };
      }

      const usage: LlmUsage = {
        input_tokens: turn.usage?.input_tokens ?? 10,
        output_tokens: turn.usage?.output_tokens ?? 5,
        total_tokens: turn.usage?.total_tokens ?? 15,
        estimated: turn.usage?.estimated ?? false,
      };

      yield {
        type: "done",
        result: {
          provider,
          model: effectiveModel,
          content: text,
          reasoning: turn.thinking ?? "",
          toolCalls,
          finishReason: turn.finishReason ?? (toolCalls.length ? "tool_calls" : "stop"),
          usage,
          ...(turn.error !== undefined ? { error: turn.error } : {}),
          ...(turn.errorStatus !== undefined ? { errorStatus: turn.errorStatus } : {}),
        },
      };
    },
  };
}

export interface BlockingToolHandle {
  handler: ToolHandler;
  gate: SeamGate;
  readonly calls: Array<Record<string, unknown>>;
}

/**
 * Wraps an optional tool handler with an abortable deterministic gate.
 * Mount directly into AppDeps.companion.handlers to intercept registered tools.
 */
export function createBlockingToolHandler(
  inner?: (args: Record<string, unknown>, deps: ToolDeps) => unknown | Promise<unknown>,
): BlockingToolHandle {
  const gate = createGate();
  const recordedCalls: Array<Record<string, unknown>> = [];

  const handler: ToolHandler = async (args, deps) => {
    recordedCalls.push(structuredClone(args));
    await gate.waitWithAbort(deps.signal);
    if (inner) return await inner(args, deps);
    return { ok: true, blocked: false };
  };

  return {
    handler,
    gate,
    get calls() {
      return recordedCalls.map((call) => structuredClone(call));
    },
  };
}

export interface ParsedSseEvent {
  event: string;
  id?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

/** Parse standard Server-Sent Events payload into structured { event, id?, data } blocks. */
export function parseSse(text: string): ParsedSseEvent[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const events: ParsedSseEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = "message";
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }

    if (!dataLines.length) continue;
    const joined = dataLines.join("\n");
    let data: unknown = joined;
    try {
      data = JSON.parse(joined);
    } catch {
      // Keep raw string for non-JSON frames such as keep-alive or [DONE].
    }
    events.push({ event, ...(id !== undefined ? { id } : {}), data });
  }

  return events;
}

export interface AgentSeamOptions {
  turns?: ScriptedTurn[];
  llm?: LlmClient | null | false | (() => LlmClient | null);
  llmMeta?: { provider?: string; model?: string };
  dbPath?: string;
  runs?: "sqlite" | "memory" | AgentRunStore;
  companionHandlers?: Record<string, ToolHandler>;
  readFile?: ToolDeps["readFile"];
  config?: ConfigRuntime | Partial<StoredConfig> | boolean | null;
  extraDeps?: Partial<AppDeps>;
}

export interface AgentSeamCallResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}

export interface AgentSeamStreamResult {
  status: number;
  headers: Headers;
  raw: string;
  events: ParsedSseEvent[];
}

export interface AgentSeam {
  app: Hono<AppEnv>;
  deps: AppDeps;
  store: SqliteCoreStore;
  agentRuns: AgentRunStore;
  call: (method: string, path: string, body?: unknown) => Promise<AgentSeamCallResult>;
  stream: (method: string, path: string, body?: unknown, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<AgentSeamStreamResult>;
  readonly seen: ScriptedLlmSnapshot[];
  pushTurns: (...turns: ScriptedTurn[]) => void;
  close: () => void;
}

function buildConfigRuntime(option: AgentSeamOptions["config"]): ConfigRuntime | null | undefined {
  if (option === undefined) return undefined;
  if (option === null || option === false) return null;
  if (option instanceof ConfigRuntime) return option;
  let stored: StoredConfig = normalizeConfig(option === true ? {} : option);
  const configStore: ConfigStore = {
    async load() {
      return structuredClone(stored);
    },
    async save(next) {
      stored = structuredClone(next);
    },
  };
  const noopFetch = (() => {
    throw new Error("ConfigRuntime noop fetch should not be called in seam tests");
  }) as unknown as NonNullable<AppDeps["fetch"]>;
  return new ConfigRuntime(configStore, noopFetch);
}

/**
 * Create a full-stack test seam wired through createApp(deps), real SqliteCoreStore,
 * SqliteAgentRunStore / MemoryAgentRunStore, and a scripted LlmClient.
 */
export function createAgentSeam(options: AgentSeamOptions = {}): AgentSeam {
  const store = new SqliteCoreStore(options.dbPath ?? ":memory:");
  const agentRuns: AgentRunStore =
    options.runs === "memory"
      ? new MemoryAgentRunStore()
      : options.runs === undefined || options.runs === "sqlite"
        ? new SqliteAgentRunStore(store)
        : options.runs;

  const useDefaultScripted = options.llm === undefined;
  const scripted = useDefaultScripted ? createScriptedLlm(options.turns ?? [], options.llmMeta) : null;

  const resolveLlmFactory = (): AppDeps["llm"] => {
    if (options.llm === false || options.llm === null) return () => null;
    if (typeof options.llm === "function") return options.llm;
    if (options.llm) return () => options.llm as LlmClient;
    return () => scripted;
  };

  const configRuntime = buildConfigRuntime(options.config);
  const companion =
    options.companionHandlers || options.readFile
      ? { handlers: options.companionHandlers ?? {}, ...(options.readFile ? { readFile: options.readFile } : {}) }
      : undefined;

  const deps: AppDeps = {
    store,
    runtime: "node",
    storage: "sqlite",
    agentRuns,
    llm: resolveLlmFactory(),
    ...(companion ? { companion } : {}),
    ...(configRuntime !== undefined ? { config: configRuntime } : {}),
    ...options.extraDeps,
  };

  if (options.extraDeps?.companion && companion) {
    deps.companion = {
      ...companion,
      ...options.extraDeps.companion,
      handlers: { ...companion.handlers, ...(options.extraDeps.companion.handlers ?? {}) },
    };
  }

  const app = createApp(deps);
  let closed = false;

  const call = async (method: string, path: string, body?: unknown): Promise<AgentSeamCallResult> => {
    const response = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, body: parsed, headers: response.headers };
  };

  const stream = async (
    method: string,
    path: string,
    body?: unknown,
    init: { signal?: AbortSignal; headers?: Record<string, string> } = {},
  ): Promise<AgentSeamStreamResult> => {
    const response = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: init.signal,
    });
    const raw = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      raw,
      events: parseSse(raw),
    };
  };

  return {
    app,
    deps,
    store,
    agentRuns,
    call,
    stream,
    get seen() {
      return scripted ? scripted.seen : [];
    },
    pushTurns(...turns: ScriptedTurn[]) {
      if (!scripted) throw new Error("pushTurns is only available when using the default scripted LLM");
      scripted.pushTurns(...turns);
    },
    close() {
      if (closed) return;
      closed = true;
      store.close();
    },
  };
}
