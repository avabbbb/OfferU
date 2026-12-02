import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

const ROOT = resolve(__dirname, "../..");

describe("Local-First Product Dreaming (HTTP E2E, Undoable Consolidation, NOOP & Privacy Firewall)", () => {
  it("detects MERGE + CORRECT + PROMOTE in 0-Token, applies with real Undo, transitions to NOOP, and keeps Git memory/ strictly untouched", async () => {
    const devMemBefore = readFileSync(resolve(ROOT, "memory/MEMORY.md"), "utf8");
    const store = new SqliteCoreStore(":memory:");
    try {
      const app = createApp({ store, runtime: "node", storage: "sqlite" });

      // Seed realistic sample career workspace
      const seedRes = await app.request("/api/agent/demo/seed", { method: "POST" });
      expect(seedRes.status).toBe(200);

      // 1. Run 0-Token Product Dreaming preview
      const previewRes = await app.request("/api/agent/profile/dream-preview", { method: "POST" });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        status: string;
        tokens_used: number;
        privacy: { local_only: boolean; cloud_upload_bytes: number; git_isolated: boolean };
        actions: Array<{ id: string; op: string; target_memory_id: number; duplicate_memory_id?: number }>;
      };

      expect(preview.status).toBe("READY");
      expect(preview.tokens_used).toBe(0);
      expect(preview.privacy).toEqual({ local_only: true, cloud_upload_bytes: 0, git_isolated: true });

      const ops = new Set(preview.actions.map((a) => a.op));
      expect(ops.has("MERGE")).toBe(true);
      expect(ops.has("CORRECT")).toBe(true);
      expect(ops.has("PROMOTE")).toBe(true);

      const beforeMemCount = (await store.all("memory")).length;

      // 2. Apply all proposed actions atomically -> returns undoable change_ids & reaches NOOP!
      const applyRes = await app.request("/api/agent/profile/dream-apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action_ids: preview.actions.map((a) => a.id) }),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as {
        applied_count: number;
        change_ids: number[];
        remaining_actions: number;
        status: string;
      };
      expect(applied.applied_count).toBe(preview.actions.length);
      expect(applied.change_ids.length).toBeGreaterThanOrEqual(preview.actions.length);
      expect(applied.remaining_actions).toBe(0);
      expect(applied.status).toBe("NOOP");

      // Duplicate draft was merged & deleted -> total memory count decreased by 1
      const afterMemCount = (await store.all("memory")).length;
      expect(afterMemCount).toBe(beforeMemCount - 1);

      // 3. Immediate second preview MUST return honest NOOP (0 actions!)
      const noopRes = await app.request("/api/agent/profile/dream-preview", { method: "POST" });
      expect(noopRes.status).toBe(200);
      const noop = (await noopRes.json()) as { status: string; actions: unknown[] };
      expect(noop.status).toBe("NOOP");
      expect(noop.actions).toEqual([]);

      // 4. Undo every change_id in reverse -> restores exact original memory count & actions!
      for (const cid of [...applied.change_ids].reverse()) {
        const undoRes = await app.request("/api/tools/undo", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ change_id: cid }),
        });
        expect(undoRes.status).toBe(200);
      }
      expect((await store.all("memory")).length).toBe(beforeMemCount);

      // 5. Developer vs. Product Privacy Firewall: repo memory/MEMORY.md byte-for-byte untouched!
      const devMemAfter = readFileSync(resolve(ROOT, "memory/MEMORY.md"), "utf8");
      expect(devMemAfter).toBe(devMemBefore);
    } finally {
      store.close();
    }
  });
});
