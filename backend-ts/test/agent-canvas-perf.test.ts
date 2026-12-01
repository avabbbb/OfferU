// Contract, HTTP & Performance tests for:
//   1. 100-Agent High-Concurrency Canvas Scheduler (IndexedMinHeap, DRR, Vegas/AIMD, SingleFlight, RingQueue)
//   2. Multi-tier Prompt Cache Engine (L1 static, L2 epoch-shared + SingleFlight, L3 LRU, Anthropic breakpoints, OpenAI prompt_cache_key, stable PII vault)
//   3. HTTP & SSE /api/agent/canvas/* endpoints running 100 simultaneous agents end-to-end
//   4. Memory & latency regressions (store coherence across writes & rollbacks)

import { afterEach, describe, expect, it } from "vitest";

import {
  AdaptiveConcurrencyLimiter,
  CanvasAgentScheduler,
  IndexedMinHeap,
  PiiSessionVault,
  PromptCacheEngine,
  RingQueue,
  SingleFlight,
  agentSystemPromptCompiled,
  createLlmClient,
  saveRecord,
  type FetchLike,
  type HeapHandle,
  type LlmStreamEvent,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
});

function openMemStore(): SqliteCoreStore {
  const s = new SqliteCoreStore(":memory:");
  stores.push(s);
  return s;
}

describe("High-Concurrency TS Data Structures & Algorithms", () => {
  it("IndexedMinHeap supports O(log N) push, pop, and arbitrary handle cancel/remove", () => {
    interface Node extends HeapHandle { priority: number; id: string }
    const heap = new IndexedMinHeap<Node>((a, b) => a.priority - b.priority);
    const items: Node[] = Array.from({ length: 50 }, (_, i) => ({ _heapIndex: -1, priority: (i * 17) % 50, id: `n_${i}` }));
    for (const item of items) heap.push(item);
    expect(heap.size).toBe(50);

    // Remove an arbitrary element in the middle (simulating AbortSignal cancel)
    expect(heap.remove(items[12])).toBe(true);
    expect(heap.remove(items[12])).toBe(false);
    expect(heap.size).toBe(49);

    const drained: number[] = [];
    while (heap.size > 0) drained.push(heap.pop()!.priority);
    for (let i = 1; i < drained.length; i += 1) {
      expect(drained[i]).toBeGreaterThanOrEqual(drained[i - 1]);
    }
  });

  it("RingQueue operates in O(1) with bounded capacity", () => {
    const q = new RingQueue<number>(8);
    for (let i = 0; i < 8; i += 1) expect(q.push(i)).toBe(true);
    expect(q.push(99)).toBe(false);
    expect(q.size).toBe(8);
    expect([q.shift(), q.shift(), q.shift()]).toEqual([0, 1, 2]);
    expect(q.push(10)).toBe(true);
    const rest: number[] = [];
    while (q.size > 0) rest.push(q.shift()!);
    expect(rest).toEqual([3, 4, 5, 6, 7, 10]);
  });

  it("SingleFlight coalesces 100 simultaneous reads into 1 execution", async () => {
    const sf = new SingleFlight<string>();
    let calls = 0;
    const results = await Promise.all(
      Array.from({ length: 100 }, () => sf.run("shared-overview", async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return "snapshot-v1";
      })),
    );
    expect(calls).toBe(1);
    expect(sf.stats.coalesced).toBe(99);
    expect(results.every((r) => r === "snapshot-v1")).toBe(true);
  });

  it("AdaptiveConcurrencyLimiter prioritizes interactive over background and backs off on 429 throttle", async () => {
    const limiter = new AdaptiveConcurrencyLimiter(() => 4, { minLimit: 1, maxLimit: 100, adaptive: true });
    // Acquire 4 slots to fill capacity
    const releases = await Promise.all([
      limiter.acquire("p"), limiter.acquire("p"), limiter.acquire("p"), limiter.acquire("p"),
    ]);
    const order: string[] = [];
    const bg = limiter.acquire("p", { priority: "background" }).then((rel) => { order.push("background"); rel(); });
    const interactive = limiter.acquire("p", { priority: "interactive" }).then((rel) => { order.push("interactive"); rel(); });
    // Release slots
    releases[0]({ latencyMs: 5, throttled: false });
    releases[1]({ latencyMs: 5, throttled: false });
    releases[2]({ latencyMs: 5, throttled: false });
    releases[3]({ latencyMs: 5, throttled: false });
    await Promise.all([bg, interactive]);
    expect(order[0]).toBe("interactive");

    // Throttle triggers AIMD multiplicative decrease (4 -> 2)
    limiter.recordThrottle("p");
    expect(limiter.snapshot().p.limit).toBe(2);
  });

  it("CanvasAgentScheduler runs 100 concurrent agents simultaneously with lock striping and zero loss", async () => {
    const scheduler = new CanvasAgentScheduler(100);
    let activeNow = 0;
    let maxObserved = 0;
    const { outcomes, metrics } = await scheduler.runBatch(
      Array.from({ length: 100 }, (_, i) => ({
        id: `node_${i + 1}`,
        priority: i % 5 === 0 ? "interactive" : "canvas",
        group: `g_${i % 10}`,
        lockKey: `conv_${i + 1}`,
        execute: async () => {
          activeNow += 1;
          if (activeNow > maxObserved) maxObserved = activeNow;
          await new Promise((r) => setTimeout(r, 12));
          activeNow -= 1;
          return i + 1;
        },
      })),
    );
    expect(outcomes).toHaveLength(100);
    expect(outcomes.every((o) => o.status === "completed")).toBe(true);
    expect(maxObserved).toBe(100);
    expect(metrics.peakConcurrency).toBe(100);
    expect(metrics.totalCompleted).toBe(100);
  });
});

describe("Multi-Tier Prompt Cache Engine & Provider Breakpoints", () => {
  it("shares L1/L2/L3 cache across 100 concurrent prompts and invalidates immediately on store write", async () => {
    const store = openMemStore();
    const ctx = { actor: "你", now: "2026-12-01T01:00:00+08:00", today: "2026-12-01" };
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "Agent 工程师", status: "saved" } }, ctx);
    const cache = new PromptCacheEngine();

    const first = await agentSystemPromptCompiled(store, ctx, {
      tools: ["overview", "search", "get"],
      skillTexts: ["评估这个岗位"],
      cache,
    });
    expect(first.fromCache).toBe(false);
    expect(first.cacheHints.enableBreakpoints).toBe(true);
    expect(first.staticChars).toBeGreaterThan(500);
    expect(first.sharedChars).toBeGreaterThan(first.staticChars);

    // 99 subsequent reads hit L3 cache with identical string reference
    const hits = await Promise.all(
      Array.from({ length: 99 }, () => agentSystemPromptCompiled(store, ctx, {
        tools: ["overview", "search", "get"],
        skillTexts: ["评估这个岗位"],
        cache,
      })),
    );
    expect(hits.every((h) => h.fromCache && h.text === first.text)).toBe(true);
    expect(cache.stats().hitRate).toBeGreaterThan(0.95);

    // Writing a new record increments store.version() and invalidates cache immediately
    await saveRecord(store, { type: "job", data: { company: "腾讯", title: "前端实习", status: "applied" } }, ctx);
    const afterWrite = await agentSystemPromptCompiled(store, ctx, {
      tools: ["overview", "search", "get"],
      skillTexts: ["评估这个岗位"],
      cache,
    });
    expect(afterWrite.fromCache).toBe(false);
    expect(afterWrite.text).toContain("\"applied\": 1");
  });

  it("PiiSessionVault preserves byte-for-byte identical masked prefix across turns", () => {
    const vault = new PiiSessionVault();
    const m1 = { role: "user" as const, content: "我的电话 13812345678，邮箱 dev@example.com" };
    const m2 = { role: "assistant" as const, content: "收到" };
    const m3 = { role: "user" as const, content: "再发一次 dev@example.com" };

    const turn1 = vault.maskMessages([m1]);
    const turn2 = vault.maskMessages([m1, m2, m3]);
    expect(turn2[0]).toBe(turn1[0]); // exact same cached reference & identical nonce!
    expect(String(turn1[0].content)).not.toContain("13812345678");
    expect(String(turn1[0].content)).not.toContain("dev@example.com");
    // Same email reuses exact same placeholder in turn 2
    const placeholder = Object.keys(vault.mapping).find((k) => vault.mapping[k] === "dev@example.com")!;
    expect(String(turn2[2].content)).toContain(placeholder);
    expect(vault.restoreText(`已联系 ${placeholder}`)).toBe("已联系 dev@example.com");
  });

  it("emits Anthropic multi-breakpoint cache_control and OpenAI prompt_cache_key + parses cached token usage", async () => {
    const seenAnthropic: any[] = [];
    const anthFetch: FetchLike = async (_url, init) => {
      seenAnthropic.push(JSON.parse(init?.body ?? "{}"));
      const chunks = [
        { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 3200, cache_creation_input_tokens: 400 } } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
      ];
      const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
      const bytes = new TextEncoder().encode(text);
      let read = false;
      return {
        ok: true,
        status: 200,
        text: async () => text,
        body: { getReader: () => ({ read: async () => (!read ? (read = true, { done: false, value: bytes }) : { done: true }) }) },
      };
    };
    const anth = createLlmClient({ provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k", model: "claude", apiFormat: "anthropic" }, { fetch: anthFetch });
    const events: LlmStreamEvent[] = [];
    for await (const e of anth.completeStream({
      messages: [
        { role: "system", content: "STATIC_RULES|SHARED_CONTEXT|DYNAMIC_JOB" },
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
      ],
      tools: [{ name: "overview", description: "d", parameters: { type: "object" } }],
      cacheHints: { enableBreakpoints: true, staticSystemChars: 13, sharedSystemChars: 28, promptCacheKey: "offeru_p_abc" },
    })) events.push(e);

    expect(Array.isArray(seenAnthropic[0].system)).toBe(true);
    expect(seenAnthropic[0].system[0]).toEqual({ type: "text", text: "STATIC_RULES|", cache_control: { type: "ephemeral" } });
    expect(seenAnthropic[0].system[1]).toEqual({ type: "text", text: "SHARED_CONTEXT|", cache_control: { type: "ephemeral" } });
    expect(seenAnthropic[0].system[2]).toEqual({ type: "text", text: "DYNAMIC_JOB" });
    expect(seenAnthropic[0].tools[0].cache_control).toEqual({ type: "ephemeral" });
    expect(seenAnthropic[0].messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });
    const done = events.at(-1);
    expect(done?.type === "done" && done.result.usage).toEqual({
      input_tokens: 3700,
      output_tokens: 12,
      total_tokens: 3712,
      estimated: false,
      cached_input_tokens: 3200,
      cache_creation_input_tokens: 400,
      cache_creation_tokens: 400,
    });

    // OpenAI prompt_cache_key + prompt_tokens_details.cached_tokens
    const seenOpenAi: any[] = [];
    const oaFetch: FetchLike = async (_url, init) => {
      seenOpenAi.push(JSON.parse(init?.body ?? "{}"));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010, prompt_tokens_details: { cached_tokens: 1800 } },
        }),
      };
    };
    const oa = createLlmClient({ provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "k", model: "gpt-4.1" }, { fetch: oaFetch });
    const oaRes = await oa.complete({
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
      cacheHints: { enableBreakpoints: true, promptCacheKey: "offeru_p_key1" },
    });
    expect(seenOpenAi[0].prompt_cache_key).toBe("offeru_p_key1");
    expect(oaRes.usage.cached_input_tokens).toBe(1800);
  });
});

describe("HTTP /api/agent/canvas/* (100 simultaneous agents end-to-end)", () => {
  it("executes 100 concurrent agents via POST /api/agent/canvas/batch and reports scheduler + prompt cache telemetry", async () => {
    const store = openMemStore();
    const ctx = { actor: "你", now: "2026-12-01T01:00:00+08:00", today: "2026-12-01" };
    await saveRecord(store, { type: "profile", data: { name: "林小风", target_role: "AI Agent 工程师" } }, ctx);
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "Agent 工程师", status: "saved" } }, ctx);
    const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store) });

    const tasks = Array.from({ length: 100 }, (_, idx) => ({
      id: `trace_${idx + 1}`,
      label: `Agent #${idx + 1}`,
      category: idx % 2 === 0 ? "岗位初筛" : "简历定制",
      priority: idx % 10 === 0 ? "interactive" : "canvas",
      message: `执行并发画布任务 #${idx + 1}`,
    }));

    const res = await app.request("/api/agent/canvas/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ max_concurrency: 100, simulation: true, tasks }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    expect(body.total).toBe(100);
    expect(body.succeeded).toBe(100);
    expect(body.failed).toBe(0);
    expect(body.scheduler.peakConcurrency).toBeGreaterThanOrEqual(50);
    expect(body.prompt_cache_delta.hits).toBeGreaterThanOrEqual(90);
    expect(body.prompt_cache_delta.provider_cached_tokens).toBeGreaterThan(0);

    const metricsRes = await app.request("/api/agent/canvas/metrics");
    expect(metricsRes.status).toBe(200);
    const metrics = await metricsRes.json() as any;
    expect(metrics.prompt_cache.totalRequests).toBeGreaterThan(0);
    expect(metrics.runtime.features.canvas_100_agents).toBe(true);
  });
});
