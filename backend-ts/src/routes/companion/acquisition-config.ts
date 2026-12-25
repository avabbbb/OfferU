// Companion-only /api/acquisition/* routes (pinned HTTP contract shared with
// Part B-5). Every handler requires deps.acquisitionConfig; when it is absent
// (non-node runtimes or a bare node app without the service) the response is
// 501 unsupported instead of a misleading 404.

import type { Context, Hono } from "hono";
import { CoreError, isAcquisitionSourceId, type AcquisitionSourceId } from "@offeru/core";

import {
  jsonBody,
  type AcquisitionConfigService,
  type AppEnv,
  type BoardLoginSource,
} from "../../app-context";

const BOARD_IDS: readonly BoardLoginSource[] = ["boss", "zhilian", "job51", "liepin"];

function configService(c: Context<AppEnv>): AcquisitionConfigService {
  const deps = c.get("deps");
  if (deps.runtime !== "node") throw new CoreError("岗位采集配置只在本机 OfferU 里可用", "unsupported");
  const config = deps.acquisitionConfig;
  if (!config) throw new CoreError("岗位采集配置只在本机 OfferU 里可用", "unsupported");
  return config;
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CoreError("请求体要是 JSON 对象", "invalid");
  }
  return value as Record<string, unknown>;
}

function sourceIdParam(c: Context<AppEnv>): AcquisitionSourceId {
  const raw = c.req.param("id") ?? "";
  if (!isAcquisitionSourceId(raw)) throw new CoreError(`未知采集来源：${raw}`, "invalid");
  return raw;
}

export function registerAcquisitionConfigCompanion(app: Hono<AppEnv>): void {
  app.get("/api/acquisition/config", async (c) => {
    const config = configService(c);
    return c.json(await config.view());
  });

  app.put("/api/acquisition/sources/:id", async (c) => {
    const config = configService(c);
    const id = sourceIdParam(c);
    const body = bodyObject(await jsonBody(c));
    if (typeof body.enabled !== "boolean") throw new CoreError("enabled 要是布尔值", "invalid");
    const source = await config.setSourceEnabled(id, body.enabled);
    return c.json({ source });
  });

  app.put("/api/acquisition/preferences", async (c) => {
    const config = configService(c);
    const body = bodyObject(await jsonBody(c));
    if (!Array.isArray(body.preferred_industries) || !body.preferred_industries.every((item) => typeof item === "string")) {
      throw new CoreError("preferred_industries 要是字符串数组", "invalid");
    }
    if (typeof body.expand_cross_industry !== "boolean") {
      throw new CoreError("expand_cross_industry 要是布尔值", "invalid");
    }
    const preferences = await config.setPreferences({
      preferred_industries: body.preferred_industries as string[],
      expand_cross_industry: body.expand_cross_industry,
    });
    return c.json({ preferences });
  });

  app.post("/api/acquisition/tenants/parse-url", async (c) => {
    const config = configService(c);
    const body = bodyObject(await jsonBody(c));
    const rawUrl = body.url;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new CoreError("请填写招聘页链接", "invalid");
    const url = rawUrl.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new CoreError("招聘页链接格式不正确", "invalid");
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new CoreError("招聘页链接只支持 http(s)", "invalid");
    }
    const parsed = config.parseUrl(url);
    if (!parsed) throw new CoreError("无法识别这个招聘页链接：目前支持主流招聘官网与 ATS 链接", "invalid");
    return c.json({ parsed });
  });

  app.post("/api/acquisition/tenants", async (c) => {
    const config = configService(c);
    const body = bodyObject(await jsonBody(c));
    const tenant = await config.addTenant(body);
    return c.json({ tenant });
  });

  app.patch("/api/acquisition/tenants/:source_id/:key", async (c) => {
    const config = configService(c);
    const rawSource = c.req.param("source_id");
    if (!isAcquisitionSourceId(rawSource)) throw new CoreError(`未知采集来源：${rawSource}`, "invalid");
    const key = c.req.param("key");
    if (!key) throw new CoreError("缺少企业标识 key", "invalid");
    const body = bodyObject(await jsonBody(c));
    const tenant = await config.updateTenant(rawSource, key, body);
    return c.json({ tenant });
  });

  app.delete("/api/acquisition/tenants/:source_id/:key", async (c) => {
    const config = configService(c);
    const rawSource = c.req.param("source_id");
    if (!isAcquisitionSourceId(rawSource)) throw new CoreError(`未知采集来源：${rawSource}`, "invalid");
    const key = c.req.param("key");
    if (!key) throw new CoreError("缺少企业标识 key", "invalid");
    await config.deleteTenant(rawSource, key);
    return c.json({ ok: true });
  });

  app.post("/api/acquisition/boards/:id/resume", async (c) => {
    const config = configService(c);
    const id = c.req.param("id") ?? "";
    if (!BOARD_IDS.includes(id as BoardLoginSource)) throw new CoreError(`不支持的登录态来源：${id}`, "invalid");
    return c.json(await config.resumeBoard(id as BoardLoginSource));
  });
}
