import { describe, expect, it } from "vitest";
import { buildInfraTelemetrySnapshot, buildReCapContextGraph, saveRecord, type PromptCacheStats } from "@offeru/core";

import { createApp } from "../src/app";
import { openStore } from "../src/store";

function cacheStats(overrides: Partial<PromptCacheStats> = {}): PromptCacheStats {
  return {
    l1StaticHits: 0,
    l2SharedHits: 0,
    l2Coalesced: 0,
    l3CompiledHits: 0,
    misses: 0,
    totalRequests: 0,
    hitRate: 0,
    avgHitUs: 0,
    avgMissUs: 0,
    speedupFactor: 0,
    providerInputTokens: 0,
    providerCachedTokens: 0,
    providerCacheCreationTokens: 0,
    providerCacheHitRate: 0,
    prefixPreservedTurns: 0,
    cacheAwareClears: 0,
    windowCompactions: 0,
    tokensSavedByClearing: 0,
    systemPrefixImmutable: true,
    ...overrides,
  };
}

describe("ReCAP Context Graph + AG-UI / A2UI Golden 3 Seconds Endpoints", () => {
  it("protects confirmed career evidence with gold shield while folding bulky raw scrapes reversibly", () => {
    const bulkyHtml = "<div>字节跳动 后端研发实习生 高并发服务岗位介绍与福利详情</div>".repeat(120);
    const messages = [
      { role: "user" as const, content: "帮我对比字节跳动后端实习生 JD 和我的高并发项目" },
      {
        role: "tool" as const,
        content: JSON.stringify({
          id: 4,
          type: "memory",
          kind: "achievement",
          title: "Go 网关延迟优化 42%",
          body: "主导 Go 工具网关 KV 缓存改造，P95 延迟降低 42%。",
          confirmed: true,
        }),
      },
      {
        role: "tool" as const,
        content: JSON.stringify({
          id: 12,
          type: "job",
          company: "字节跳动",
          title: "后端实习生",
          html: bulkyHtml,
          text: bulkyHtml,
        }),
      },
      { role: "assistant" as const, content: "正在整理第一版对标。" },
      { role: "user" as const, content: "帮我把核心改动写进简历" },
      { role: "assistant" as const, content: "好的，基于记忆 #4 生成红绿 Diff。" },
    ];

    const graph = buildReCapContextGraph(messages, {
      queryHint: "字节跳动 后端 KV 缓存",
      modelOrProvider: "anthropic",
      prefixHitRate: 0.9,
    });

    expect(graph.shieldedEvidenceCount).toBeGreaterThanOrEqual(1);
    expect(graph.reversibleHandlesCount).toBeGreaterThanOrEqual(1);
    expect(graph.retainedTokens).toBeLessThan(graph.totalTokens);
    expect(graph.estimatedSavingsPct).toBeGreaterThanOrEqual(65);
    expect(graph.compressionRatio).toBeGreaterThan(2);
    expect(graph.edges.some((e) => e.relation === "evicted_handle")).toBe(true);
    expect(graph.nodes.some((n) => n.id === "memory:4" && n.shielded)).toBe(true);
  });

  it("buildInfraTelemetrySnapshot is honest: cold store reports unmeasured/null/0, measured events report exact observed values", async () => {
    const store = openStore(":memory:");
    try {
      await saveRecord(store, { type: "memory", data: { kind: "project", title: "已确认经历", body: "做了 10 轮压测", confirmed: true } }, { actor: "你", now: "2026-12-20T02:00:00Z", today: "2026-12-20" });
      const cold = await buildInfraTelemetrySnapshot(store, cacheStats());
      expect(cold.kv_cache.measured).toBe(false);
      expect(cold.kv_cache.prefix_hit_rate_pct).toBeNull();
      expect(cold.recap.estimated_savings_pct).toBe(0);
      expect(cold.gepa_rsi.best_factuality_score).toBeNull();
      expect(cold.data_sovereignty.confirmed_evidence_count).toBe(1);

      await saveRecord(store, {
        type: "doc",
        data: {
          kind: "skill",
          title: "已验证专长",
          body: "只引用真实证据",
          skill_spec: {
            skill_id: "verified_skill_v1",
            when: "评估岗位时",
            keywords: ["评估"],
            example: "评估",
            version: 2,
            status: "verified",
            source_feedback_ids: [],
            failure_attributions: [],
            feedback_quotes: [],
            eval_report: { rubric_vector: { factuality: 92 } },
          },
        },
      }, { actor: "你", now: "2026-12-20T02:01:00Z", today: "2026-12-20" });

      const measured = await buildInfraTelemetrySnapshot(store, cacheStats({
        totalRequests: 4,
        l3CompiledHits: 3,
        misses: 1,
        hitRate: 0.75,
        speedupFactor: 2.5,
        providerInputTokens: 1000,
        providerCachedTokens: 600,
        providerCacheHitRate: 0.6,
        tokensSavedByClearing: 200,
        cacheAwareClears: 1,
        windowCompactions: 1,
      }));
      expect(measured.kv_cache.measured).toBe(true);
      expect(measured.kv_cache.prefix_hit_rate_pct).toBe(60);
      expect(measured.kv_cache.tokens_saved).toBe(800);
      expect(measured.recap.estimated_savings_pct).toBe(67);
      expect(measured.recap.shielded_evidence_count).toBe(1);
      expect(measured.recap.reversible_handles_count).toBe(2);
      expect(measured.gepa_rsi.best_factuality_score).toBe(92);
      expect(measured.gepa_rsi.verified_skills).toBe(1);
    } finally {
      store.close();
    }
  });

  it("runs instant 0-Token triage, AG-UI SSE stream, sample workspace seed/clear, and live infra telemetry over HTTP", async () => {
    const store = openStore(":memory:");
    const app = createApp({ store, runtime: "node", storage: "sqlite" });

    try {
      // 1. Instant 0-Token triage works on a brand-new empty workspace (0 profile, 0 jobs, 0 LLM key)
      const triageRes = await app.request("/api/agent/triage/instant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "字节跳动 后端开发实习生（杭州）https://jobs.bytedance.com/campus/123 熟悉 Go Python AI Agent 高并发",
          save: true,
        }),
      });
      expect(triageRes.status).toBe(200);
      const triage = (await triageRes.json()) as {
        company: string;
        triage_score: number;
        tokens_used: number;
        saved_job_id: number | null;
        ag_ui_events: Array<{ type: string }>;
        a2ui_surface: { op: string; components: unknown[] };
      };
      expect(triage.company).toBe("字节跳动");
      expect(triage.tokens_used).toBe(0);
      expect(triage.triage_score).toBeGreaterThanOrEqual(80);
      expect(triage.saved_job_id).toBeTypeOf("number");
      expect(triage.ag_ui_events.some((e) => e.type === "RUN_STARTED")).toBe(true);
      expect(triage.ag_ui_events.some((e) => e.type === "A2UI_SURFACE_UPDATE")).toBe(true);
      expect(triage.ag_ui_events.some((e) => e.type === "STATE_DELTA")).toBe(true);
      expect(triage.a2ui_surface.op).toBe("createSurface");
      expect(triage.a2ui_surface.components.length).toBeGreaterThanOrEqual(4);

      // 2. AG-UI SSE stream endpoint
      const sseRes = await app.request("/api/agent/ag-ui/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "米哈游 AI 生态工具链研发实习生 上海 TypeScript Python" }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: RUN_STARTED");
      expect(sseText).toContain("event: A2UI_SURFACE_UPDATE");
      expect(sseText).toContain("event: KV_TELEMETRY");
      expect(sseText).toContain("event: DONE");

      // Cold-store telemetry before any real LLM/cache request: honest null/0 values (even before seeding skills).
      const coldTelRes = await app.request("/api/agent/infra/telemetry");
      const coldTel = (await coldTelRes.json()) as {
        kv_cache: { measured: boolean; prefix_hit_rate_pct: number | null };
        recap: { estimated_savings_pct: number };
        gepa_rsi: { best_factuality_score: number | null };
      };
      expect(coldTel.gepa_rsi.best_factuality_score).toBeNull();

      // 3. Seed & Clear Sample Workspace
      const seedRes = await app.request("/api/agent/demo/seed", { method: "POST" });
      expect(seedRes.status).toBe(200);
      const seeded = (await seedRes.json()) as { seeded: boolean; counts: { jobs: number; docs: number } };
      expect(seeded.seeded).toBe(true);
      expect(seeded.counts.jobs).toBe(4);
      expect(seeded.counts.docs).toBe(7);
      expect((await store.all("doc")).filter((doc) => doc.sample_pack === "golden_3s_demo_v1")).toHaveLength(7);
      const bank = await app.request("/api/interview/questions?company=" + encodeURIComponent("字节跳动"));
      expect(bank.status).toBe(200);
      expect(((await bank.json()) as unknown[]).length).toBeGreaterThanOrEqual(3);
      const reviews = await app.request("/api/interviews/reviews");
      expect(reviews.status).toBe(200);
      expect(((await reviews.json()) as { items: unknown[] }).items.length).toBeGreaterThanOrEqual(1);

      // 4. Infra Telemetry reflects seeded sample workspace, ReCAP, GEPA, KV, and Capability Layers
      const telRes = await app.request("/api/agent/infra/telemetry");
      expect(telRes.status).toBe(200);
      const tel = (await telRes.json()) as {
        is_sample_workspace: boolean;
        data_sovereignty: { local_only: boolean; cloud_upload_bytes: number; confirmed_evidence_count: number };
        kv_cache: { measured: boolean; prefix_hit_rate_pct: number | null; system_prefix_immutable: boolean };
        recap: { estimated_savings_pct: number; shielded_evidence_count: number };
        gepa_rsi: { active_specialties: number; best_factuality_score: number | null };
        protocols: { ag_ui_version: string; a2ui_enabled: boolean; mcp_http_ready: boolean };
        capability_layers: { local_free: unknown[]; agentic_accelerator: unknown[] };
      };
      expect(tel.is_sample_workspace).toBe(true);
      expect(tel.data_sovereignty.local_only).toBe(true);
      expect(tel.data_sovereignty.cloud_upload_bytes).toBe(0);
      expect(tel.data_sovereignty.confirmed_evidence_count).toBeGreaterThanOrEqual(3);
      expect(tel.kv_cache.system_prefix_immutable).toBe(true);
      expect(tel.kv_cache.measured).toBe(typeof tel.kv_cache.prefix_hit_rate_pct === "number");
      expect(typeof tel.recap.estimated_savings_pct).toBe("number");
      expect(tel.gepa_rsi.active_specialties).toBeGreaterThanOrEqual(1);
      expect(tel.gepa_rsi.best_factuality_score).toBe(100);
      expect(tel.protocols.ag_ui_version).toBe("1.0");
      expect(tel.protocols.a2ui_enabled).toBe(true);
      expect(tel.protocols.mcp_http_ready).toBe(true);
      expect(tel.capability_layers.local_free.length).toBeGreaterThanOrEqual(4);
      expect(tel.capability_layers.agentic_accelerator.length).toBeGreaterThanOrEqual(4);

      // 5. Round 3: Cursor-style Grounded Resume Diff Preview + Apply + Real Undo!
      const docs = await store.all("doc");
      const resumeDoc = docs.find((d) => d.kind === "resume");
      const allJobs = await store.all("job");
      const mihoyoJob = allJobs.find((j) => String(j.company ?? "").includes("米哈游"));
      expect(resumeDoc).toBeTruthy();
      expect(mihoyoJob).toBeTruthy();

      const diffRes = await app.request("/api/agent/resume/diff-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc_id: resumeDoc!.id, job_id: mihoyoJob!.id }),
      });
      expect(diffRes.status).toBe(200);
      const diffData = (await diffRes.json()) as {
        score_before: number;
        score_after_all: number;
        factuality_summary: { passed: boolean; cited_hunks: number; ai_fluff_cleaned: number };
        role_intelligence: { common_ground: unknown[]; senior_plus_one: unknown[]; evidence_gaps: unknown[] };
        hunks: Array<{
          id: string;
          section_id: string;
          item_id: string;
          bullet_index: number;
          before_text: string;
          after_text: string;
          citations: Array<{ memory_id: number; verified: boolean; quote: string }>;
        }>;
      };
      expect(diffData.hunks.length).toBeGreaterThanOrEqual(3);
      expect(new Set(diffData.hunks.map((h) => h.after_text)).size).toBe(diffData.hunks.length);
      expect(new Set(diffData.hunks.map((h) => h.citations[0]?.memory_id)).size).toBeGreaterThanOrEqual(3);
      expect(diffData.score_after_all).toBeGreaterThan(diffData.score_before);
      expect(diffData.factuality_summary.passed).toBe(true);
      expect(diffData.factuality_summary.cited_hunks).toBeGreaterThanOrEqual(2);
      expect(diffData.factuality_summary.ai_fluff_cleaned).toBeGreaterThanOrEqual(1);
      expect(diffData.hunks[0].citations[0].verified).toBe(true);
      expect(diffData.role_intelligence.common_ground.length).toBeGreaterThanOrEqual(2);
      expect(diffData.role_intelligence.senior_plus_one.length).toBeGreaterThanOrEqual(1);

      // Apply first hunk and confirm real persistence + undoable change_id
      const firstHunk = diffData.hunks[0];
      const applyRes = await app.request("/api/agent/resume/apply-diff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          doc_id: resumeDoc!.id,
          edits: [{
            section_id: firstHunk.section_id,
            item_id: firstHunk.item_id,
            bullet_index: firstHunk.bullet_index,
            after_text: firstHunk.after_text,
          }],
        }),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as { applied_count: number; change_id: number };
      expect(applied.applied_count).toBe(1);
      expect(applied.change_id).toBeGreaterThan(0);

      // Undo the applied change via /api/tools/undo -> verify exact rollback!
      const undoRes = await app.request("/api/tools/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ change_id: applied.change_id }),
      });
      expect(undoRes.status).toBe(200);
      const restoredDoc = await store.get("doc", resumeDoc!.id);
      expect(JSON.stringify(restoredDoc?.resume)).toContain(firstHunk.before_text);

      // 6. Clear sample workspace cleanly removes ONLY sample records (preserving user's saved job!)
      const clearRes = await app.request("/api/agent/demo/clear", { method: "POST" });
      expect(clearRes.status).toBe(200);
      const cleared = (await clearRes.json()) as { deleted: number };
      expect(cleared.deleted).toBeGreaterThanOrEqual(12);
      const remainingJobs = await store.all("job");
      expect(remainingJobs.length).toBe(1);
      expect(remainingJobs[0].id).toBe(triage.saved_job_id);
    } finally {
      store.close();
    }
  });
});
