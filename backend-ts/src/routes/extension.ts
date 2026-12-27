// SmartFill, extension profile/resume/feedback/version routes + reversible submission receipts.
// Runtime-agnostic (zero node:* imports): works on Node companion and browser/Worker.
// SmartFill cache/feedback/receipts persist via deps.extensionStore when available (SQLite on companion).

import type { Context, Hono } from "hono";
import {
  buildSmartFillCatalog,
  computeSmartFillModuleCounts,
  CoreError,
  deterministicSmartFillMap,
  matchSmartFillFieldMap,
  matchSmartFillOption,
  nowIso,
  projectSmartFillProfile,
  resumeDetailDto,
  resumeDocHtml,
  resumeListItemDto,
  sanitizeStructuralMappings,
  saveRecord,
  sortResumeDocs,
  todayIso,
  type SmartFillAiMapping,
  type SmartFillCatalogItem,
  type SmartFillFieldCandidate,
  type SmartFillFieldMapFragment,
} from "@offeru/core";

import { jsonBody, type AppEnv } from "../app-context";
import { needRenderer } from "./resume";
import { APP_VERSION } from "../version";

const MAX_FIELDS = 200;
const MAX_CATALOG = 500;
const MAX_FRAGMENTS = 200;
const MAX_CANDIDATES = 200;
const MAX_LOGS = 100;
const MAX_KEY_LEN = 128;
const MAX_CACHE_BODY_BYTES = 256 * 1024;
const MAX_RUN_LOG_BYTES = 64 * 1024;
const MAX_RECEIPT_KEY_LEN = 200;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const EXTENSION_ACTOR = "插件";
const JOB_STATUS_SET = new Set(["saved", "ready", "applied", "test", "interview", "offer", "rejected", "closed"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function boundedStr(v: unknown, name: string, maxLen: number): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new CoreError(`${name} 必须是字符串`, "invalid");
  const s = v.trim();
  if (s.length > maxLen) throw new CoreError(`${name} 长度不能超过 ${maxLen}`, "invalid");
  return s;
}

function requiredStr(v: unknown, name: string, maxLen: number): string {
  const s = boundedStr(v, name, maxLen);
  if (!s) throw new CoreError(`${name} 不能为空`, "invalid");
  return s;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function validateFields(raw: unknown): SmartFillFieldCandidate[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new CoreError("fields 必须是数组", "invalid");
  if (raw.length > MAX_FIELDS) throw new CoreError(`fields 数量不能超过 ${MAX_FIELDS}`, "invalid");
  return raw.map((item) => {
    if (!isObj(item)) throw new CoreError("fields 元素必须是对象", "invalid");
    return item as unknown as SmartFillFieldCandidate;
  });
}

function validateCatalog(raw: unknown): SmartFillCatalogItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new CoreError("catalog 必须是数组", "invalid");
  if (raw.length > MAX_CATALOG) throw new CoreError(`catalog 数量不能超过 ${MAX_CATALOG}`, "invalid");
  return raw.map((item) => {
    if (!isObj(item)) throw new CoreError("catalog 元素必须是对象", "invalid");
    if (item.aliases !== undefined && !Array.isArray(item.aliases)) {
      throw new CoreError("catalog.aliases 必须是数组", "invalid");
    }
    return item as unknown as SmartFillCatalogItem;
  });
}

function validateFragments(raw: unknown): SmartFillFieldMapFragment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new CoreError("fragments 必须是数组", "invalid");
  if (raw.length > MAX_FRAGMENTS) throw new CoreError(`fragments 数量不能超过 ${MAX_FRAGMENTS}`, "invalid");
  return raw.map((item) => {
    if (!isObj(item)) throw new CoreError("fragments 元素必须是对象", "invalid");
    const index = Number(item.item_index);
    return {
      module_name: typeof item.module_name === "string" ? item.module_name.slice(0, 120) : "",
      field_label: typeof item.field_label === "string" ? item.field_label.slice(0, 120) : "",
      item_index: Number.isFinite(index) && index > 0 ? Math.trunc(index) : 1,
    };
  });
}

function validateCandidates(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new CoreError("candidates 必须是数组", "invalid");
  if (raw.length > MAX_CANDIDATES) throw new CoreError(`candidates 数量不能超过 ${MAX_CANDIDATES}`, "invalid");
  return raw.map((item, index) => {
    if (typeof item !== "string") throw new CoreError(`candidates[${index}] 必须是字符串`, "invalid");
    if (item.length > 200) throw new CoreError(`candidates[${index}] 长度不能超过 200`, "invalid");
    return item.trim();
  }).filter(Boolean);
}

function newShortId(prefix: string): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function parseIncludeValues(c: Context<AppEnv>): boolean {
  const flag = c.req.query("include_values");
  return flag === "1" || flag === "true";
}

export function registerExtension(app: Hono<AppEnv>): void {
  // Profile projection for SmartFill (handles both /api/profile and /api/profile/?_ts=...).
  const profileRoute = async (c: Context<AppEnv>) => {
    const deps = c.get("deps");
    const rawResumeId = c.req.query("resume_id");
    const resumeId = rawResumeId && /^\d+$/.test(rawResumeId) ? Number(rawResumeId) : null;
    const profile = await projectSmartFillProfile(deps.store, { resumeId });
    return c.json(profile);
  };
  app.get("/api/profile", profileRoute);
  app.get("/api/profile/", profileRoute);

  app.post("/api/profile/smart-fill/ping", (c) => {
    const deps = c.get("deps");
    return c.json({
      ok: true,
      mode: "deterministic",
      runtime: deps.runtime,
    });
  });

  app.get("/api/profile/smart-fill/catalog", async (c) => {
    const deps = c.get("deps");
    const profile = await projectSmartFillProfile(deps.store);
    return c.json({ catalog: buildSmartFillCatalog(profile, parseIncludeValues(c)) });
  });

  app.post("/api/profile/smart-fill/map", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const fields = validateFields(body.fields);
    const catalog = validateCatalog(body.catalog);
    const profile = await projectSmartFillProfile(deps.store);
    const runId = newShortId("sf");
    const result = deterministicSmartFillMap(fields, catalog, profile, runId);
    return c.json(result);
  });

  app.post("/api/profile/smart-fill/cache/get", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const cacheKey = requiredStr(body.cacheKey, "cacheKey", MAX_KEY_LEN);
    const adapterId = boundedStr(body.adapterId, "adapterId", MAX_KEY_LEN);
    const modelSignature = boundedStr(body.modelSignature, "modelSignature", MAX_KEY_LEN);
    if (!deps.extensionStore) {
      return c.json({ hit: false, mappings: [], channel: "none", fallbackUsed: false });
    }
    const hit = deps.extensionStore.getCache(cacheKey, adapterId, modelSignature, Date.now());
    if (!hit) return c.json({ hit: false, mappings: [], channel: "none", fallbackUsed: false });
    return c.json({
      hit: true,
      mappings: sanitizeStructuralMappings(hit.mappings),
      channel: hit.channel,
      fallbackUsed: hit.fallbackUsed,
      ...(hit.runId ? { runId: hit.runId } : {}),
    });
  });

  app.post("/api/profile/smart-fill/cache/set", async (c) => {
    const deps = c.get("deps");
    if (!deps.extensionStore) throw new CoreError("这个运行环境不持久化 SmartFill 缓存：请连本机 OfferU", "unsupported");
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    if (byteLength(JSON.stringify(body)) > MAX_CACHE_BODY_BYTES) {
      throw new CoreError("SmartFill 缓存请求体不能超过 256 KB", "invalid");
    }
    const cacheKey = requiredStr(body.cacheKey, "cacheKey", MAX_KEY_LEN);
    const adapterId = boundedStr(body.adapterId, "adapterId", MAX_KEY_LEN);
    const modelSignature = boundedStr(body.modelSignature, "modelSignature", MAX_KEY_LEN);
    const runId = boundedStr(body.runId, "runId", MAX_KEY_LEN) || undefined;
    if (body.mappings !== undefined && !Array.isArray(body.mappings)) {
      throw new CoreError("mappings 必须是数组", "invalid");
    }
    const ttlRaw = Number(body.ttlSeconds);
    const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw > 0
      ? Math.min(7 * 24 * 60 * 60, Math.max(60, Math.trunc(ttlRaw)))
      : 24 * 60 * 60;
    const mappings: SmartFillAiMapping[] = sanitizeStructuralMappings(body.mappings);
    const channel = body.channel === "plugin-direct" || body.channel === "backend" ? body.channel : "none";
    const now = Date.now();
    deps.extensionStore.setCache({
      cacheKey,
      adapterId,
      modelSignature,
      mappings,
      channel,
      fallbackUsed: Boolean(body.fallbackUsed),
      runId,
      expiresAt: now + ttlSeconds * 1000,
    }, now);
    return c.json({ ok: true });
  });

  // Intentional bounded no-op in F-1: future diagnostic storage must sanitize logs before persisting.
  app.post("/api/profile/smart-fill/runs/log", async (c) => {
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    if (body.runId !== undefined) boundedStr(body.runId, "runId", MAX_KEY_LEN);
    if (body.logs !== undefined && !Array.isArray(body.logs)) throw new CoreError("logs 必须是数组", "invalid");
    const logs = Array.isArray(body.logs) ? body.logs : [];
    if (logs.length > MAX_LOGS) throw new CoreError(`logs 数量不能超过 ${MAX_LOGS}`, "invalid");
    if (logs.some((entry) => !isObj(entry))) throw new CoreError("logs 元素必须是对象", "invalid");
    if (byteLength(JSON.stringify(body)) > MAX_RUN_LOG_BYTES) {
      throw new CoreError("SmartFill 日志请求体不能超过 64 KB", "invalid");
    }
    return c.json({ ok: true, accepted: logs.length });
  });

  app.post("/api/profile/smart-fill/option-match", async (c) => {
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const candidates = validateCandidates(body.candidates);
    const resumeValue = boundedStr(body.resume_value, "resume_value", 200);
    const level1 = boundedStr(body.level1_title, "level1_title", 120);
    const level2 = boundedStr(body.level2_title, "level2_title", 120);
    return c.json(matchSmartFillOption({
      candidates,
      resume_value: resumeValue,
      ...(level1 ? { level1_title: level1 } : {}),
      ...(level2 ? { level2_title: level2 } : {}),
    }));
  });

  app.post("/api/profile/smart-fill/field-map", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const fragments = validateFragments(body.fragments);
    const profile = await projectSmartFillProfile(deps.store);
    return c.json(matchSmartFillFieldMap(fragments, profile));
  });

  app.post("/api/profile/smart-fill/module-count", async (c) => {
    const deps = c.get("deps");
    const profile = await projectSmartFillProfile(deps.store);
    return c.json(computeSmartFillModuleCounts(profile));
  });

  // Extension popup resume list/detail/image export.
  const resumeListRoute = async (c: Context<AppEnv>) => {
    const deps = c.get("deps");
    const [docs, profile] = await Promise.all([deps.store.all("doc"), deps.store.first("profile")]);
    const profileName = typeof profile?.name === "string" ? profile.name : "";
    return c.json(sortResumeDocs(docs).map((doc) => resumeListItemDto(doc, profileName)));
  };
  app.get("/api/resume", resumeListRoute);
  app.get("/api/resume/", resumeListRoute);

  app.get("/api/resume/:doc_id{[0-9]+}", async (c) => {
    const deps = c.get("deps");
    const id = Number(c.req.param("doc_id"));
    const [doc, profile] = await Promise.all([deps.store.get("doc", id), deps.store.first("profile")]);
    if (!doc || doc.kind !== "resume") throw new CoreError("简历不存在", "not_found");
    const profileName = typeof profile?.name === "string" ? profile.name : "";
    return c.json(resumeDetailDto(doc, profileName));
  });

  app.get("/api/resume/:doc_id{[0-9]+}/export/image", async (c) => {
    const { store, files, renderer } = c.get("deps");
    const rawScale = c.req.query("scale");
    if (rawScale !== undefined) {
      const scale = Number(rawScale);
      if (!Number.isFinite(scale) || scale < 1 || scale > 2) {
        throw new CoreError("scale 必须在 1 到 2 之间", "invalid");
      }
    }
    const doc = await store.get("doc", Number(c.req.param("doc_id")));
    if (!doc || doc.kind !== "resume") throw new CoreError("简历不存在", "not_found");
    const printer = needRenderer(renderer);
    const html = await resumeDocHtml(store, doc, files);
    const bytes = await printer.png(html);
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "image/png" });
  });

  app.post("/api/feedback", async (c) => {
    const deps = c.get("deps");
    if (!deps.extensionStore) throw new CoreError("这个运行环境不保存反馈：请连本机 OfferU", "unsupported");
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const content = requiredStr(body.content, "content", 4000);
    const contact = boundedStr(body.contact, "contact", 200);
    const rawCreatedAt = boundedStr(body.created_at, "created_at", 40);
    const createdAt = rawCreatedAt && ISO_DATE_RE.test(rawCreatedAt) ? rawCreatedAt : new Date().toISOString();
    const id = newShortId("fb");
    deps.extensionStore.insertFeedback(id, content, contact, createdAt);
    return c.json({ ok: true, id });
  });

  app.get("/api/extension/version", (c) => {
    return c.json({
      version: APP_VERSION,
      latest_version: APP_VERSION,
      min_supported_version: "0.1.0",
      download_url: null,
    });
  });

  // 1-click reversible receipt writeback: saved/ready -> applied (or evidence only for later statuses).
  app.post("/api/companion/submit/receipt", async (c) => {
    const deps = c.get("deps");
    if (deps.storage === "none") {
      throw new CoreError("这个运行环境不能记录投递回执：请连本机 OfferU 或使用网页版本地存储", "unsupported");
    }
    const body = await jsonBody(c);
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    const jobId = Number(body.job_id);
    if (!Number.isInteger(jobId) || jobId <= 0) throw new CoreError("job_id 必须是正整数", "invalid");
    const idempotencyKey = requiredStr(body.idempotency_key, "idempotency_key", MAX_RECEIPT_KEY_LEN);
    const sourceUrl = requiredStr(body.source_url, "source_url", 2000);
    const company = boundedStr(body.company, "company", 200);
    const role = boundedStr(body.role, "role", 200);
    const applicationId = boundedStr(body.application_id, "application_id", 200);
    let appliedResumeId: number | null = null;
    if (body.applied_resume_id !== undefined && body.applied_resume_id !== null) {
      const parsed = Number(body.applied_resume_id);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new CoreError("applied_resume_id 必须是正整数或 null", "invalid");
      }
      appliedResumeId = parsed;
    }
    let occurredAt = Date.now();
    if (body.occurred_at !== undefined && body.occurred_at !== null) {
      const parsed = Number(body.occurred_at);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new CoreError("occurred_at 必须是正数时间戳", "invalid");
      occurredAt = Math.trunc(parsed);
    }

    const job = await deps.store.get("job", jobId);
    if (!job) throw new CoreError("岗位不存在", "not_found");
    const jobStatus = typeof job.status === "string" ? job.status : "saved";
    if (!JOB_STATUS_SET.has(jobStatus)) throw new CoreError("岗位状态不合法", "invalid");

    const already = (row: { job_id: number; applied_resume_id: number | null; change_id: number | null; idempotency_key: string }, status: string) => c.json({
      ok: true,
      status: "already-processed",
      job_id: row.job_id,
      job_status: status,
      applied_resume_id: row.applied_resume_id,
      change_id: row.change_id,
      idempotency_key: row.idempotency_key,
    });

    const assertReceiptJob = (row: { job_id: number }): void => {
      if (row.job_id !== jobId) {
        throw new CoreError("这个幂等键已经用于另一个岗位的回执", "conflict");
      }
    };

    const store = deps.extensionStore ?? null;
    if (store) {
      const existing = store.getReceipt(idempotencyKey);
      if (existing) {
        assertReceiptJob(existing);
        return already(existing, jobStatus);
      }
    } else {
      const prior = isObj(job.submission_receipt) ? job.submission_receipt : null;
      if (prior && String(prior.idempotency_key ?? "") === idempotencyKey) {
        return c.json({
          ok: true,
          status: "already-processed",
          job_id: jobId,
          job_status: jobStatus,
          applied_resume_id: typeof job.applied_resume_id === "number" ? job.applied_resume_id : null,
          change_id: null,
          idempotency_key: idempotencyKey,
        });
      }
    }

    if (appliedResumeId !== null) {
      const resume = await deps.store.get("doc", appliedResumeId);
      if (!resume || resume.kind !== "resume") {
        throw new CoreError("applied_resume_id 要是一份简历（doc kind=resume）的 id", "invalid");
      }
      const boundJob = typeof resume.job_id === "number" ? resume.job_id : null;
      if (boundJob !== null && boundJob !== jobId) {
        throw new CoreError("这份简历绑定的是别的岗位，不能用于当前岗位", "invalid");
      }
    }

    const now = nowIso();
    const createdAt = new Date().toISOString();
    const finalCompany = company || (typeof job.company === "string" ? job.company : "");
    const finalRole = role || (typeof job.title === "string" ? job.title : "");
    let reserved = false;
    if (store) {
      reserved = store.insertReceipt({
        idempotency_key: idempotencyKey,
        job_id: jobId,
        applied_resume_id: appliedResumeId,
        source_url: sourceUrl,
        company: finalCompany,
        role: finalRole,
        application_id: applicationId,
        occurred_at: occurredAt,
        change_id: null,
        created_at: createdAt,
      });
      if (!reserved) {
        const existing = store.getReceipt(idempotencyKey);
        if (existing) {
          assertReceiptJob(existing);
          return already(existing, jobStatus);
        }
      }
    }

    const advance = jobStatus === "saved" || jobStatus === "ready";
    const evidence = {
      idempotency_key: idempotencyKey,
      source_url: sourceUrl,
      ...(company ? { company } : {}),
      ...(role ? { role } : {}),
      ...(applicationId ? { application_id: applicationId } : {}),
      occurred_at: occurredAt,
      recorded_at: now,
    };
    const patch: Record<string, unknown> = { submission_receipt: evidence };
    if (advance) {
      patch.status = "applied";
      if (appliedResumeId !== null) patch.applied_resume_id = appliedResumeId;
    } else if (appliedResumeId !== null) {
      patch.applied_resume_id = appliedResumeId;
    }

    try {
      const saved = await saveRecord(deps.store, {
        type: "job",
        id: jobId,
        data: patch,
      }, {
        actor: EXTENSION_ACTOR,
        now,
        today: todayIso(),
        op: `ext_receipt:${idempotencyKey}`,
      });
      const finalStatus = typeof saved.record.status === "string" ? saved.record.status : jobStatus;
      const finalResumeId = typeof saved.record.applied_resume_id === "number" ? saved.record.applied_resume_id : appliedResumeId;
      store?.updateReceiptResult?.(idempotencyKey, saved.change_id, finalResumeId);
      return c.json({
        ok: true,
        status: "processed",
        job_id: jobId,
        job_status: finalStatus,
        applied_resume_id: finalResumeId,
        change_id: saved.change_id,
        idempotency_key: idempotencyKey,
      });
    } catch (error) {
      if (reserved) store?.deleteReceipt?.(idempotencyKey);
      throw error;
    }
  });
}
