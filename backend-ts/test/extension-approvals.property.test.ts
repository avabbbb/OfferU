// HITL for the extension's ingest token (2026-12-07): record writes wait for the user's yes in OfferU,
// money / mail / wholesale overwrites never open. Properties:
//   P1 every tool outside CONFIRM_TOOLS, and every non-tool route but the login windows, is "deny" for any body;
//   P2 a queued write changes nothing until approved, runs exactly once, and only from outside the extension;
//   P3 a record edited after queueing is refused as stale; an expired or rejected request never runs.
import fc from "fast-check";
import { TOOL_NAMES } from "@offeru/core";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { CONFIRM_TOOLS, ExtensionApprovals, APPROVAL_TTL_MS, classifyExtensionWrite } from "../src/extension-gate";
import { registerCompanionRoutes } from "../src/routes/companion";
import { SqliteCoreStore } from "../src/store";

const TOKEN = "ingest-token-1234567890abcdef";
const EXT = { "content-type": "application/json", origin: "chrome-extension://abc", "x-offeru-ingest-token": TOKEN };
const LOCAL = { "content-type": "application/json" };
const MONEY_OR_OUTBOUND = ["/api/config/", "/api/config/test-llm", "/api/config/fetch-models", "/api/config/llm-providers/import",
  "/api/mail/configure", "/api/mail/test", "/api/data/import", "/api/data/import-all", "/api/agent/data/restore",
  "/api/agent/runtime/runs", "/api/agent/canvas/stream", "/api/jobs/evaluate", "/api/resume/1/tailor", "/api/sync/now"];

function setup() {
  const store = new SqliteCoreStore(":memory:");
  const app = createApp({ store, runtime: "node", storage: "sqlite", pairingToken: () => "pairing-token-1234567890abcdef", ingestToken: () => TOKEN });
  registerCompanionRoutes(app);
  const snap = async () => JSON.stringify(await store.dumpAll());
  return { store, app, snap };
}

const post = (app: ReturnType<typeof setup>["app"], path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });

describe("extension write tiers", () => {
  it("P1: tools outside the confirm list and money / mail / import routes are always denied", async () => {
    const denyTools = TOOL_NAMES.filter((n) => !(CONFIRM_TOOLS as readonly string[]).includes(n));
    expect(denyTools).toEqual(expect.arrayContaining(["mail", "import_data", "evaluate_jobs", "tailor_resume", "web_search", "draft_email", "sync_inbox_emails"]));
    await fc.assert(fc.asyncProperty(
      fc.oneof(fc.constantFrom(...denyTools).map((n) => `/api/tools/${n}`), fc.constantFrom(...MONEY_OR_OUTBOUND)),
      fc.oneof(fc.constant({}), fc.constant({ type: "event", data: { kind: "deadline" } }), fc.dictionary(fc.string(), fc.jsonValue())),
      async (path, body) => {
        expect(await classifyExtensionWrite("POST", path, async () => body)).toBe("deny");
      },
    ), { numRuns: 200 });
  });

  it("P1: non-POST is denied; confirm tools need an object body", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(await classifyExtensionWrite(method, "/api/tools/save", async () => ({}))).toBe("deny");
    expect(await classifyExtensionWrite("POST", "/api/tools/save", async () => { throw new Error("bad"); })).toBe("deny");
    expect(await classifyExtensionWrite("POST", "/api/tools/save", async () => ({ type: "profile", data: {} }))).toBe("confirm");
    expect(await classifyExtensionWrite("POST", "/api/companion/board-login/boss/start", async () => ({}))).toBe("confirm");
    expect(await classifyExtensionWrite("POST", "/api/companion/extension-approvals/x/approve", async () => ({}))).toBe("deny");
  });
});

describe("extension approvals end to end", () => {
  it("P2: queued save changes nothing, the extension cannot approve it, the user's yes runs it once", async () => {
    const { store, app, snap } = setup();
    try {
      const before = await snap();
      const queued = await post(app, "/api/tools/save", EXT, { type: "memory", data: { kind: "note", title: "插件存的", body: "x" } });
      expect(queued.status).toBe(202);
      const { approval } = await queued.json() as { approval: { id: string; action_label: string } };
      expect(approval.action_label).toContain("浏览器插件想要");
      expect(await snap()).toBe(before);

      for (const path of [`/api/companion/extension-approvals/${approval.id}/approve`, `/api/companion/extension-approvals/${approval.id}/reject`]) {
        expect((await post(app, path, EXT)).status).toBe(403);
      }
      expect(await snap()).toBe(before);
      const list = await (await app.request("/api/companion/extension-approvals")).json() as { items: unknown[] };
      expect(list.items).toHaveLength(1);

      const ok = await post(app, `/api/companion/extension-approvals/${approval.id}/approve`, LOCAL);
      expect(ok.status).toBe(200);
      const after = await snap();
      expect(after).not.toBe(before);
      expect((await post(app, `/api/companion/extension-approvals/${approval.id}/approve`, LOCAL)).status).toBe(409);
      expect(await snap()).toBe(after);
      const status = await (await app.request(`/api/companion/extension-approvals/${approval.id}`)).json() as { status: string };
      expect(status.status).toBe("approved");
    } finally { store.close(); }
  });

  it("P2: never-allow routes are refused outright and queue nothing", async () => {
    const { store, app, snap } = setup();
    try {
      const before = await snap();
      for (const path of MONEY_OR_OUTBOUND) expect((await post(app, path, EXT, { any: 1 })).status, path).toBe(403);
      const list = await (await app.request("/api/companion/extension-approvals")).json() as { items: unknown[] };
      expect(list.items).toHaveLength(0);
      expect(await snap()).toBe(before);
    } finally { store.close(); }
  });

  it("P3: rejected never runs; a record edited after queueing is stale", async () => {
    const { store, app, snap } = setup();
    try {
      const made = await post(app, "/api/tools/save", LOCAL, { type: "job", data: { title: "PM", company: "米哈游" } });
      const job = (await made.json() as { record: { id: number } }).record;
      expect(job.id).toBeGreaterThan(0);
      const rejectMe = await (await post(app, "/api/tools/delete", EXT, { type: "job", id: job.id })).json() as { approval: { id: string } };
      expect((await post(app, `/api/companion/extension-approvals/${rejectMe.approval.id}/reject`, LOCAL)).status).toBe(200);
      expect((await post(app, `/api/companion/extension-approvals/${rejectMe.approval.id}/approve`, LOCAL)).status).toBe(409);

      const q = await (await post(app, "/api/tools/save", EXT, { type: "job", id: job.id, data: { title: "插件改的" } })).json() as { approval: { id: string } };
      await new Promise((r) => setTimeout(r, 1100)); // updated_at has 1 s resolution
      await post(app, "/api/tools/save", LOCAL, { type: "job", id: job.id, data: { title: "我自己改的" } });
      const before = await snap();
      const res = await post(app, `/api/companion/extension-approvals/${q.approval.id}/approve`, LOCAL);
      expect(res.status).toBe(409);
      expect((await res.json() as { status: string }).status).toBe("stale");
      expect(await snap()).toBe(before);
    } finally { store.close(); }
  });

  it("P3: an expired request never runs, and the queue is bounded", async () => {
    let t = 1_000_000;
    const a = new ExtensionApprovals(null, () => t);
    const item = await a.create("POST", "/api/companion/board-login/boss/start", "{}");
    expect(item?.action_label).toContain("BOSS 直聘");
    t += APPROVAL_TTL_MS + 1;
    let ran = 0;
    const out = await a.approve(item!.id, async () => { ran += 1; return { status: 200, body: {} }; });
    expect(out?.item.status).toBe("expired");
    expect(ran).toBe(0);
    for (let i = 0; i < 20; i += 1) expect(await a.create("POST", "/api/tools/save", "{}")).not.toBeNull();
    expect(await a.create("POST", "/api/tools/save", "{}")).toBeNull();
    // retry() also respects MAX_PENDING: a full queue never becomes 21 pending items.
    expect(a.retry(item!.id)).toMatchObject({ retried: false, full: true });
    expect(a.pendingCount()).toBe(20);
  });
});
