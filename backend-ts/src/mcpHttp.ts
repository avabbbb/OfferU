// Zero-dependency Streamable HTTP MCP (Model Context Protocol 2025-03-26) server for OfferU Companion.
// Connects external Super Agents (Claude Code, Cursor, Codex, Windsurf) directly to @offeru/core's
// ALL_TOOL_SPECS & live Career Vault over JSON-RPC 2.0 on `/mcp` with zero external MCP SDK packages.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { ALL_TOOL_SPECS, isCoreError, nowIso, overview, syncUserTimeZoneFromStore, todayIso, type CoreStore } from "@offeru/core";

import type { SqliteCoreStore } from "./store";
import { callTool, type ToolRuntime } from "./tools";

const MAX_BODY = 8 * 1024 * 1024;
const MCP_PATH = "/mcp";
const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "offeru-mcp", version: "0.2.0" };

interface McpSession {
  id: string;
  createdAt: number;
  initialized: boolean;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpHttpHandler {
  /** Handles the request when it targets `/mcp`; returns false for every other path. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Closes every live session. */
  close(): Promise<void>;
}

class BodyTooLargeError extends Error {
  constructor() {
    super(`请求体超过 ${MAX_BODY / 1024 / 1024} MB`);
  }
}

function pathnameOf(req: IncomingMessage): string {
  return new URL(req.url || "/", "http://127.0.0.1").pathname;
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

function rpcResult(
  res: ServerResponse,
  id: string | number | null,
  result: unknown,
  headers: Record<string, string> = {},
): void {
  writeJson(res, 200, { jsonrpc: "2.0", id, result }, headers);
}

function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
  headers: Record<string, string> = {},
): void {
  writeJson(res, status, { jsonrpc: "2.0", id, error: { code, message } }, headers);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY) throw new BodyTooLargeError();

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.resume();
    };
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY) settle(new BodyTooLargeError());
      else chunks.push(buffer);
    };
    const onEnd = (): void => settle();
    const onError = (cause: Error): void => settle(cause);

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = (await readBody(req)).toString("utf8").trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

/**
 * Create a pure-TS Streamable HTTP MCP handler over a CoreStore (or ToolRuntime).
 * Supports initialize, notifications/initialized, ping, tools/list, tools/call,
 * resources/list, resources/read, and DELETE /mcp session cleanup.
 */
export function createMcpHttpHandler(storeOrRuntime: CoreStore | ToolRuntime): McpHttpHandler {
  const sessions = new Map<string, McpSession>();
  const runtime: ToolRuntime = typeof (storeOrRuntime as CoreStore).transaction === "function"
    ? { store: storeOrRuntime as CoreStore }
    : (storeOrRuntime as ToolRuntime);

  const dispatchRpc = async (
    rpc: JsonRpcRequest,
    sessionId: string | undefined,
    res: ServerResponse,
  ): Promise<void> => {
    const id = rpc.id ?? null;
    const method = String(rpc.method ?? "").trim();
    const params = (rpc.params && typeof rpc.params === "object") ? rpc.params : {};

    if (!method) {
      rpcError(res, 400, -32600, "缺少 JSON-RPC method", id);
      return;
    }

    if (method === "initialize") {
      const sid = randomUUID();
      sessions.set(sid, { id: sid, createdAt: Date.now(), initialized: true });
      rpcResult(
        res,
        id,
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions: "OfferU local-first Career OS MCP server. All mutations are recorded and 1-click undoable.",
        },
        { "Mcp-Session-Id": sid },
      );
      return;
    }

    if (method === "notifications/initialized") {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (sessionId && !sessions.has(sessionId)) {
      rpcError(res, 404, -32001, "MCP 会话不存在或已关闭，请重新 initialize", id);
      return;
    }

    if (method === "ping") {
      rpcResult(res, id, { ok: true, server: SERVER_INFO.name });
      return;
    }

    if (method === "tools/list") {
      const tools = ALL_TOOL_SPECS.map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
      }));
      rpcResult(res, id, { tools });
      return;
    }

    if (method === "tools/call") {
      const name = String(params.name ?? "").trim();
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
        ? (params.arguments as Record<string, unknown>)
        : {};
      if (!name) {
        rpcError(res, 400, -32602, "tools/call 缺少 name 参数", id);
        return;
      }
      try {
        const result = await callTool(name, args, runtime, "agent:mcp");
        rpcResult(res, id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (cause) {
        const message = isCoreError(cause)
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : "工具调用失败";
        rpcResult(res, id, {
          content: [{ type: "text", text: JSON.stringify({ error: message }) }],
          isError: true,
        });
      }
      return;
    }

    if (method === "resources/list") {
      rpcResult(res, id, {
        resources: [
          {
            uri: "offeru://overview",
            name: "OfferU Career Overview",
            description: "Live local-first job pipeline, upcoming interviews, and recent undoable changes.",
            mimeType: "application/json",
          },
        ],
      });
      return;
    }

    if (method === "resources/read") {
      const uri = String(params.uri ?? "").trim();
      if (uri !== "offeru://overview") {
        rpcError(res, 404, -32002, `未知资源 URI: ${uri}`, id);
        return;
      }
      await syncUserTimeZoneFromStore(runtime.store);
      const snap = await overview(runtime.store, { actor: "agent:mcp", now: nowIso(), today: todayIso() });
      rpcResult(res, id, {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(snap, null, 2),
          },
        ],
      });
      return;
    }

    rpcError(res, 404, -32601, `未知 MCP 方法: ${method}`, id);
  };

  return {
    async handle(req, res) {
      if (pathnameOf(req) !== MCP_PATH) return false;
      const method = (req.method || "GET").toUpperCase();
      const sessionId = headerOf(req, "mcp-session-id");

      if (method === "DELETE") {
        if (!sessionId || !sessions.delete(sessionId)) {
          rpcError(res, 404, -32001, "MCP 会话不存在", null);
          return true;
        }
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return true;
      }

      if (method === "GET") {
        writeJson(res, 200, {
          protocol: "mcp-streamable-http",
          protocolVersion: MCP_PROTOCOL_VERSION,
          server: SERVER_INFO,
          toolsCount: ALL_TOOL_SPECS.length,
          activeSessions: sessions.size,
        });
        return true;
      }

      if (method !== "POST") {
        rpcError(res, 405, -32600, `不支持的 HTTP 方法: ${method}`, null, { Allow: "GET, POST, DELETE" });
        return true;
      }

      let body: unknown;
      try {
        body = await readJson(req);
      } catch (cause) {
        if (cause instanceof BodyTooLargeError) {
          rpcError(res, 413, -32600, cause.message);
        } else {
          rpcError(res, 400, -32700, "JSON 解析失败");
        }
        return true;
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        rpcError(res, 400, -32600, "请求体必须是 JSON-RPC 2.0 对象");
        return true;
      }

      await dispatchRpc(body as JsonRpcRequest, sessionId, res);
      return true;
    },

    async close() {
      sessions.clear();
    },
  };
}

let shared: { store: SqliteCoreStore; handler: McpHttpHandler } | undefined;

export async function handleMcpHttp(
  store: SqliteCoreStore,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (pathnameOf(req) !== MCP_PATH) return false;
  if (!shared || shared.store !== store) {
    if (shared) await shared.handler.close();
    shared = { store, handler: createMcpHttpHandler(store) };
  }
  return await shared.handler.handle(req, res);
}

export async function closeMcpHttp(): Promise<void> {
  if (!shared) return;
  const current = shared;
  shared = undefined;
  await current.handler.close();
}
