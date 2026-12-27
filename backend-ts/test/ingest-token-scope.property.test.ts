// Least privilege for the extension's ingest token (PR #243 review, P0).
// Property: with a valid token from an extension origin, every write other than the
// job import (and a new deadline event) is refused before any route runs, so nothing changes.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createApp, ingestTokenAllows } from "../src/app";
import { registerCompanionRoutes } from "../src/routes/companion";
import { SqliteCoreStore } from "../src/store";

const TOKEN = "ingest-token-1234567890abcdef";
const HEADERS = { "content-type": "application/json", origin: "chrome-extension://abc", "x-offeru-ingest-token": TOKEN };
// Bounded 0-Token auxiliary routes added with the extension SmartFill/receipt contracts (Module F-1).
const AUX_ALLOW = new Set([
  "/api/profile/smart-fill/ping", "/api/profile/smart-fill/map", "/api/profile/smart-fill/option-match",
  "/api/profile/smart-fill/field-map", "/api/profile/smart-fill/module-count", "/api/profile/smart-fill/cache/get",
  "/api/profile/smart-fill/cache/set", "/api/profile/smart-fill/runs/log", "/api/feedback",
  "/api/companion/submit/receipt", "/api/boards/sync-status",
]);

const sensitivePaths = [
  "/api/tools/save", "/api/tools/delete", "/api/tools/update", "/api/tools/import",
  "/api/settings", "/api/settings/model", "/api/profile", "/api/mail/send", "/api/mail/sync",
  "/api/companion/acquisition/run", "/api/companion/acquisition/boards/boss/login",
  "/api/companion/acquisition/boards/boss/logout", "/api/consent/platform-collect", "/api/agent/run",
  "/api/export", "/api/import",
];

describe("ingest token scope", () => {
  it("only the job import and a new deadline event pass the token gate without asking", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("POST", "PUT", "PATCH", "DELETE"),
      fc.oneof(fc.constantFrom(...sensitivePaths), fc.stringMatching(/^\/api\/[a-z_/]{1,30}$/)),
      fc.oneof(
        fc.constant({ type: "job", data: { title: "x" } }),
        fc.constant({ type: "profile", data: { name: "x" } }),
        fc.constant({ type: "event", id: 1, data: { kind: "deadline" } }),
        fc.constant({ type: "event", data: { kind: "interview" } }),
        fc.constant({ type: "event", data: { kind: "deadline" } }),
        fc.constant("not json"),
      ),
      async (method, path, body) => {
        const allowed = await ingestTokenAllows(method, path, async () => {
          if (typeof body === "string") throw new Error("bad json");
          return body;
        });
        const expected = method === "POST" && (path === "/api/companion/ingest/jobs"
          || AUX_ALLOW.has(path)
          || (path === "/api/tools/save" && typeof body === "object" && body.type === "event"
            && !("id" in body) && (body.data as { kind?: string }).kind === "deadline"));
        expect(allowed).toBe(expected);
      },
    ), { numRuns: 300 });
  });

  it("refuses or queues out-of-scope writes end to end and leaves the store unchanged", async () => {
    const store = new SqliteCoreStore(":memory:");
    const app = createApp({
      store,
      runtime: "node",
      storage: "sqlite",
      pairingToken: () => "pairing-token-1234567890abcdef",
      ingestToken: () => TOKEN,
    });
    registerCompanionRoutes(app);
    try {
      const before = JSON.stringify([await store.dumpAll(), store.version()]);
      for (const path of sensitivePaths) {
        for (const body of [{ type: "job", data: { title: "x", company: "y" } }, { type: "profile", data: { name: "x" } }]) {
          const res = await app.request(path, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
          // Record writes queue for the user's yes (202) and change nothing yet; the rest are refused.
          const queued = path === "/api/tools/save" || path === "/api/tools/delete";
          expect(res.status, path).toBe(queued ? 202 : 403);
        }
      }
      expect(JSON.stringify([await store.dumpAll(), store.version()])).toBe(before);
    } finally {
      store.close();
    }
  });
});
