// Browser-extension job ingest: the only write path the extension needs on the companion.
// A dedicated local token is required even though the request comes from 127.0.0.1; the same
// token is enforced for every chrome-extension:// write in app.ts.

import { timingSafeEqual } from "node:crypto";

import type { Hono } from "hono";
import { CoreError, saveRecord } from "@offeru/core";

import { jsonBody, requestContext, type AppEnv } from "../../app-context";
import { callTool } from "../../tools";
import { toolRuntime } from "../tools";

function matches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerIngestCompanion(app: Hono<AppEnv>): void {
  app.post("/api/companion/ingest/jobs", async (c) => {
    const deps = c.get("deps");
    if (!deps.ingestToken) throw new CoreError("采集写入只在本机 OfferU 里可用", "unsupported");
    const supplied = c.req.header("x-offeru-ingest-token") || "";
    if (!matches(supplied, deps.ingestToken())) {
      throw new CoreError("本机采集 Token 不正确", "forbidden");
    }
    const body = await jsonBody(c);
    if (!body || typeof body !== "object") throw new CoreError("请求体必须是 JSON 对象");
    const payload = body as { type?: unknown; data?: unknown; job?: unknown; deadline?: unknown };
    if (payload.type !== undefined && payload.type !== "job") {
      throw new CoreError("这里只能写入岗位", "invalid");
    }
    const data = payload.data ?? payload.job;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new CoreError("缺少岗位数据", "invalid");
    }
    // 带截止日期：岗位和截止事项同一个事务、同一批次写入（W2-3）；岗位已存在但还没有截止事项时补上。
    if (typeof payload.deadline === "string" && payload.deadline.trim()) {
      const { notes, ...saved } = await saveRecord(deps.store, { type: "job", data: data as Record<string, unknown> }, requestContext(c), { deadline: payload.deadline.trim() });
      deps.autonomyScheduler?.notifyRecordChange("ingest:job");
      return c.json(notes?.length ? { ...saved, warning: notes.join("\n") } : saved);
    }
    const result = await callTool(
      "save",
      { type: "job", data },
      toolRuntime(deps),
      c.get("actor"),
      c.req.raw.signal,
    );
    deps.autonomyScheduler?.notifyRecordChange("ingest:job");
    return c.json(result as object);
  });
}
