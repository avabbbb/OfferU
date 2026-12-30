import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import {
  applyProductDreamActions,
  normalizeCompanyMatchKey,
  previewProductDreaming,
  saveRecord,
  undoChange,
  type CoreContext,
} from "@offeru/core";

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

      // 4. ONE undo on the shared batch op restores every merged/deleted/updated record atomically!
      const undoRes = await app.request("/api/tools/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ change_id: applied.change_ids[0] }),
      });
      expect(undoRes.status).toBe(200);
      expect((await store.all("memory")).length).toBe(beforeMemCount);
      const restoredPreviewRes = await app.request("/api/agent/profile/dream-preview", { method: "POST" });
      expect((await restoredPreviewRes.json() as { status: string }).status).toBe("READY");

      // 5. Developer vs. Product Privacy Firewall: repo memory/MEMORY.md byte-for-byte untouched!
      const devMemAfter = readFileSync(resolve(ROOT, "memory/MEMORY.md"), "utf8");
      expect(devMemAfter).toBe(devMemBefore);
    } finally {
      store.close();
    }
  });

  it("matches companies by full normalized boundary (no 2-char prefix mismatches) and keeps MERGE unique text + PROMOTE gate + atomic undo", async () => {
    expect(normalizeCompanyMatchKey("腾讯科技有限公司")).toBe("腾讯");
    expect(normalizeCompanyMatchKey("Tencent Inc.")).toBe("tencent");
    expect(normalizeCompanyMatchKey("字节跳动（中国）有限公司")).toBe("字节跳动中国");

    const store = new SqliteCoreStore(":memory:");
    try {
      let clock = Date.parse("2026-12-20T02:00:00Z");
      const ctx = (actor = "你"): CoreContext => ({ actor, now: new Date((clock += 60_000)).toISOString(), today: "2026-12-20" });
      const tencentMusic = (await saveRecord(store, { type: "job", data: { company: "腾讯音乐", title: "产品实习生", status: "interview" } }, ctx())).record;
      const tencent = (await saveRecord(store, { type: "job", data: { company: "腾讯", title: "平台产品实习生", status: "interview" } }, ctx())).record;
      const m1 = (await saveRecord(store, { type: "memory", data: { kind: "note", title: "备忘：准备参加腾讯一面", body: "下周三一面", confirmed: true } }, ctx())).record;
      const m2 = (await saveRecord(store, { type: "memory", data: { kind: "note", title: "备忘：准备参加腾讯音乐一面", body: "下周三一面", confirmed: true } }, ctx())).record;
      const m3 = (await saveRecord(store, { type: "memory", data: { kind: "note", title: "准备参加腾讯云一面", body: "下周三一面", confirmed: true } }, ctx())).record;

      const preview = await previewProductDreaming(store);
      const corrections = preview.actions.filter((action) => action.op === "CORRECT");
      expect(corrections.find((action) => action.target_memory_id === m1.id)?.title).toContain("腾讯 · 面试中");
      expect(corrections.find((action) => action.target_memory_id === m1.id)?.title).not.toContain("腾讯音乐");
      expect(corrections.find((action) => action.target_memory_id === m2.id)?.title).toContain("腾讯音乐 · 面试中");
      expect(corrections.find((action) => action.target_memory_id === m3.id)).toBeUndefined();
      expect(tencentMusic.id).not.toBe(tencent.id);

      const store2 = new SqliteCoreStore(":memory:");
      try {
        const keep = (await saveRecord(store2, {
          type: "memory",
          data: { kind: "project", title: "OfferU 求职工作台", body: "负责全栈开发；使用 Hono 与 SQLite。", confirmed: true },
        }, ctx())).record;
        const draft = (await saveRecord(store2, {
          type: "memory",
          data: { kind: "project", title: "OfferU 求职工作台", body: "负责全栈开发；使用 Hono 与 SQLite。另外完成了 12 个核心模块的可视化看板。", confirmed: false },
        }, ctx())).record;
        const goodPending = (await saveRecord(store2, {
          type: "memory",
          data: { kind: "project", title: "压测缓存优化", body: "主导 Redis 缓存优化，P99 延迟降低 30%", confirmed: false },
        }, ctx())).record;
        const practicePending = await store2.put("memory", {
          kind: "practice", title: "模拟面试练习", body: "练习回答准确率 95%", confirmed: false,
        }, { now: ctx().now });
        const mockPending = await store2.put("memory", {
          kind: "project", title: "模拟面试来源", body: "模拟面试里说提升了 40% 性能", confirmed: false, source: "mock_interview",
        }, { now: ctx().now });
        const tagPending = (await saveRecord(store2, {
          type: "memory",
          data: { kind: "project", title: "带练习标签", body: "练习内容 80%", confirmed: false, tags: ["practice"] },
        }, ctx())).record;

        const preview2 = await previewProductDreaming(store2);
        const merge = preview2.actions.find((action) => action.op === "MERGE" && action.target_memory_id === keep.id && action.duplicate_memory_id === draft.id);
        expect(merge).toBeTruthy();
        if (merge?.mutation.kind === "merge_into") {
          expect(merge.mutation.next_body).toContain("负责全栈开发；使用 Hono 与 SQLite。");
          expect(merge.mutation.next_body).toContain("另外完成了 12 个核心模块的可视化看板。");
        }
        const promotes = preview2.actions.filter((action) => action.op === "PROMOTE").map((action) => action.target_memory_id);
        expect(promotes).toContain(goodPending.id);
        expect(promotes).not.toContain(practicePending.id);
        expect(promotes).not.toContain(mockPending.id);
        expect(promotes).not.toContain(tagPending.id);
        expect(preview2.actions.some((action) => action.op === "PROMOTE" && action.target_memory_id === draft.id)).toBe(false);

        const applied = await applyProductDreamActions(store2, preview2.actions.map((action) => action.id), ctx());
        expect(applied.applied_count).toBe(preview2.actions.length);
        const mergedKeep = await store2.get("memory", keep.id);
        expect(String(mergedKeep?.body)).toContain("另外完成了 12 个核心模块的可视化看板。");
        expect(await store2.get("memory", draft.id)).toBeNull();
        expect((await store2.get("memory", goodPending.id))?.confirmed).toBe(true);

        // ONE undo call on change_ids[0] restores the whole atomic batch.
        await undoChange(store2, { change_id: applied.change_ids[0] }, ctx());
        expect(String((await store2.get("memory", keep.id))?.body)).toBe("负责全栈开发；使用 Hono 与 SQLite。");
        expect(await store2.get("memory", draft.id)).toMatchObject({ confirmed: false });
        expect((await store2.get("memory", goodPending.id))?.confirmed).toBe(false);
      } finally {
        store2.close();
      }
    } finally {
      store.close();
    }
  });
});
