// Domestic 4-board (BOSS / Zhilian / 51job / Liepin) in-site follow-up routes.
// Worker-safe: zero node:* imports. Mounts BOTH the sync/follow-up APIs and the
// companion-only BOSS activity sync endpoint (501 when no companion service is injected).

import type { Context, Hono } from "hono";
import {
  BOARD_FOLLOWUP_QUEUE_LIMIT,
  BOARD_SYNC_ACTOR,
  BOARD_SYNC_MAX_BODY_BYTES,
  buildFollowupDraft,
  computeBoardFollowupQueue,
  CoreError,
  FOLLOWUP_DRAFT_KINDS,
  nowIso,
  reconcileBoardActivities,
  todayIso,
  validateBoardActivityItems,
  type BoardFollowupKind,
  type FollowupDraftKind,
} from "@offeru/core";

import type { AppEnv } from "../app-context";

const MAX_DRAFT_BODY_BYTES = 16 * 1024;

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

async function readStrictJson(c: Context<AppEnv>, maxBytes: number, limitLabel: string): Promise<unknown> {
  const declared = Number(c.req.header("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new CoreError(`请求体不能超过 ${limitLabel}`, "invalid");
  }
  const text = await c.req.text();
  if (text && byteLength(text) > maxBytes) {
    throw new CoreError(`请求体不能超过 ${limitLabel}`, "invalid");
  }
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CoreError("请求体不是合法 JSON", "invalid");
  }
}

function rejectUnknownKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new CoreError(`请求体含未知字段：${unknown.join(", ")}`, "invalid");
}

export function registerBoardFollowup(app: Hono<AppEnv>): void {
  app.post("/api/boards/sync-status", async (c) => {
    const deps = c.get("deps");
    const body = await readStrictJson(c, BOARD_SYNC_MAX_BODY_BYTES, "128 KB");
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    rejectUnknownKeys(body, ["items"]);
    const items = validateBoardActivityItems(body.items);
    // Runtime actor is always "插件": board writes stay reversible and terminal statuses await user confirmation.
    const result = await reconcileBoardActivities(deps.store, items, {
      actor: BOARD_SYNC_ACTOR,
      now: nowIso(),
      today: todayIso(),
    });
    deps.autonomyScheduler?.notifyRecordChange("board:sync");
    return c.json(result);
  });

  app.get("/api/boards/followups", async (c) => {
    const deps = c.get("deps");
    const [jobs, events] = await Promise.all([deps.store.all("job"), deps.store.all("event")]);
    const generatedAt = nowIso();
    const items = computeBoardFollowupQueue(jobs, events, generatedAt).slice(0, BOARD_FOLLOWUP_QUEUE_LIMIT);
    const counts: Record<BoardFollowupKind, number> = { hr_replied: 0, stale_applied: 0, upcoming_interview: 0 };
    for (const item of items) counts[item.kind] += 1;
    return c.json({ items, counts, generated_at: generatedAt });
  });

  app.post("/api/boards/followups/draft", async (c) => {
    const deps = c.get("deps");
    const body = await readStrictJson(c, MAX_DRAFT_BODY_BYTES, "16 KB");
    if (!isObj(body)) throw new CoreError("请求体必须是 JSON 对象", "invalid");
    rejectUnknownKeys(body, ["job_id", "kind"]);
    const rawJobId = body.job_id;
    if (typeof rawJobId !== "number" || !Number.isInteger(rawJobId) || rawJobId <= 0) {
      throw new CoreError("job_id 必须是正整数", "invalid");
    }
    if (typeof body.kind !== "string" || !(FOLLOWUP_DRAFT_KINDS as readonly string[]).includes(body.kind)) {
      throw new CoreError("kind 只能是 greet / followup / interview_confirm", "invalid");
    }
    const kind = body.kind as FollowupDraftKind;
    const [job, profile] = await Promise.all([
      deps.store.get("job", rawJobId),
      deps.store.first("profile"),
    ]);
    if (!job) throw new CoreError("岗位不存在", "not_found");
    return c.json(buildFollowupDraft(job, profile ?? null, kind));
  });

  // Companion-only verified BOSS read-only pull; web / Worker answer 501 honestly.
  app.post("/api/companion/boards/boss/sync-activity", async (c) => {
    const deps = c.get("deps");
    if (!deps.boardActivitySync) {
      throw new CoreError("BOSS 站内进度同步只在本机 OfferU 里可用", "unsupported");
    }
    const result = await deps.boardActivitySync.sync();
    return c.json(result);
  });
}
