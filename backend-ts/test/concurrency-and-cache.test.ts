import { afterEach, describe, expect, it } from "vitest";

import {
  AdaptivePriorityBulkhead,
  MAX_CONCURRENT_AGENT_RUNS,
  ModelCallLimiter,
  PROMPT_CACHE_BOUNDARY,
  RingDeque,
  Singleflight,
  USER_ACTOR,
  agentSystemPrompt,
  buildStaticPromptPrefix,
  bumpStoreEpoch,
  createAgentRuntime,
  createLlmClient,
  epochCached,
  exportCareerVault,
  getStoreEpoch,
  isReadOnlyCall,
  limitLlm,
  overview,
  parseScheduleInstruction,
  promptCacheKeyFor,
  runAgentLoop,
  saveRecord,
  splitPromptForCache,
  storeCacheStats,
  type AgentTool,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

const CTX = { actor: USER_ACTOR, now: "2026-12-01T09:00:00", today: "2026-12-01" };

const openStores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of openStores) s.close();
  openStores.length = 0;
});

function makeStore(): SqliteCoreStore {
  const s = new SqliteCoreStore(":memory:");
  openStores.push(s);
  return s;
}

async function collectEvents(stream: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("V4.3 High-Concurrency Pure-TS Primitives", () => {
  it("RingDeque sustains O(1) push/shift/wrap-around/grow across 10,000 items", () => {
    const dq = new RingDeque<number>(8);
    let nextPush = 0;
    let nextPop = 0;
    for (let round = 0; round < 500; round += 1) {
      for (let i = 0; i < 20; i += 1) dq.push(nextPush++);
      for (let i = 0; i < 12; i += 1) expect(dq.shift()).toBe(nextPop++);
    }
    while (dq.size > 0) expect(dq.shift()).toBe(nextPop++);
    expect(nextPush).toBe(10_000);
    expect(nextPop).toBe(10_000);
    expect(dq.shift()).toBeUndefined();
  });

  it("Singleflight coalesces 100 identical concurrent calls into 1 execution", async () => {
    const sf = new Singleflight();
    let executions = 0;
    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        sf.do("overview:2026-12-01", async () => {
          executions += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { answer: 42 };
        }),
      ),
    );
    expect(executions).toBe(1);
    expect(results).toHaveLength(100);
    expect(results.every((r) => r.answer === 42)).toBe(true);
    expect(sf.stats()).toEqual({ calls: 100, executions: 1, coalesced: 99, inFlight: 0 });
  });

  it("StoreEpochCache guarantees zero stale reads across save/delete and accelerates overview + career_vault", async () => {
    const store = makeStore();
    const initialEpoch = getStoreEpoch(store);
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI 产品实习", status: "saved" } }, CTX);
    expect(getStoreEpoch(store)).toBeGreaterThan(initialEpoch);

    // 50 concurrent overview reads coalesce into 1 cold compute, followed by pure cache hits
    const batch = await Promise.all(Array.from({ length: 50 }, () => overview(store, CTX)));
    expect(batch.every((o) => o.jobs.saved === 1)).toBe(true);
    expect(storeCacheStats(store).singleflight.coalesced).toBeGreaterThanOrEqual(49);

    // Warm cache hit
    const warm = await overview(store, CTX);
    expect(warm.jobs.saved).toBe(1);
    expect(storeCacheStats(store).hits).toBeGreaterThanOrEqual(1);

    // Career vault bundle caching preserves fresh exported_at while reusing serialized files
    const v1 = await exportCareerVault(store, "2026-12-01T09:00:00");
    const v2 = await exportCareerVault(store, "2026-12-01T09:05:00");
    expect(v1.files.length).toBe(v2.files.length);
    expect(v1.files.length).toBeGreaterThan(0);
    expect(v2.exported_at).toBe("2026-12-01T09:05:00");

    // Mutation immediately invalidates epoch -> zero stale reads!
    await saveRecord(store, { type: "job", data: { company: "腾讯", title: "大模型产品实习", status: "applied" } }, CTX);
    const afterWrite = await overview(store, CTX);
    expect(afterWrite.jobs.saved + afterWrite.jobs.applied).toBe(2);

    // Mid-flight write invalidation: a slow read that started before a write must NOT pollute cache
    let resolveSlow!: () => void;
    const gate = new Promise<void>((r) => { resolveSlow = r; });
    const slowPromise = epochCached(store, "slow-key", async () => {
      await gate;
      return "stale-value";
    });
    bumpStoreEpoch(store);
    resolveSlow();
    expect(await slowPromise).toBe("stale-value");
    expect(await epochCached(store, "slow-key", async () => "fresh-value")).toBe("fresh-value");
  });

  it("AdaptivePriorityBulkhead enforces priority, anti-starvation aging, AIMD 429 throttle/recovery, provider isolation, and O(1) abort", async () => {
    let fakeNow = 1_000;
    const bulkhead = new AdaptivePriorityBulkhead({
      maxLimit: 2,
      minLimit: 1,
      agingMs: 500,
      now: () => fakeNow,
    });

    // Occupy both slots on provider A
    const p1 = await bulkhead.acquire("provider-a", { priority: "normal" });
    const p2 = await bulkhead.acquire("provider-a", { priority: "normal" });

    // Provider B is completely isolated and proceeds immediately!
    const pb = await bulkhead.acquire("provider-b", { priority: "background" });
    expect(bulkhead.metrics()["provider-b"].active).toBe(1);
    pb.release();

    // Queue background, abortable normal, and interactive waiters on provider A
    const order: string[] = [];
    const bgWaiter = bulkhead.acquire("provider-a", { priority: "background" }).then((p) => {
      order.push("background");
      return p;
    });
    const ac = new AbortController();
    const abortedWaiter = bulkhead.acquire("provider-a", { priority: "normal", signal: ac.signal });
    const interactiveWaiter = bulkhead.acquire("provider-a", { priority: "interactive" }).then((p) => {
      order.push("interactive");
      return p;
    });

    ac.abort(new Error("user cancelled"));
    await expect(abortedWaiter).rejects.toThrow("user cancelled");

    // Release 1 slot before aging threshold -> interactive preempts background!
    fakeNow += 100;
    p1.release();
    const pInteractive = await interactiveWaiter;
    expect(order).toEqual(["interactive"]);

    // Queue another interactive, but advance clock past agingMs so waiting background ages and does NOT starve!
    fakeNow += 600;
    const interactive2 = bulkhead.acquire("provider-a", { priority: "interactive" }).then((p) => {
      order.push("interactive-2");
      return p;
    });
    p2.release();
    const pBg = await bgWaiter;
    expect(order).toEqual(["interactive", "background"]);

    pInteractive.release();
    const pInt2 = await interactive2;
    expect(order).toEqual(["interactive", "background", "interactive-2"]);

    // AIMD throttle cuts window 2 -> 1, then additive successes recover 1 -> 2
    pBg.reportThrottle();
    expect(bulkhead.metrics()["provider-a"].window).toBe(1);
    expect(bulkhead.metrics()["provider-a"].throttled).toBe(1);
    pBg.release();
    pInt2.reportSuccess();
    pInt2.release();
    expect(bulkhead.metrics()["provider-a"].window).toBe(2);
    expect(bulkhead.metrics()["provider-a"].aborted).toBe(1);
  });

  it("limitLlm triggers AIMD throttle automatically on HTTP 429 and recovers cleanly", async () => {
    const limiter = new ModelCallLimiter(() => 4);
    let calls = 0;
    const fakeLlm: LlmClient = {
      provider: "openai",
      model: "gpt-4.1",
      async chat() {
        calls += 1;
        if (calls === 1) throw new Error("HTTP 429 rate limit exceeded");
        return "ok";
      },
      async *completeStream() {
        yield {
          type: "done",
          result: {
            provider: "openai",
            model: "gpt-4.1",
            content: "ok",
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
          },
        };
      },
    };
    const wrapped = limitLlm(fakeLlm, limiter, "interactive");
    await expect(wrapped.chat([{ role: "user", content: "hi" }])).rejects.toThrow("429");
    expect(limiter.metrics().openai.window).toBe(2);
    expect(limiter.metrics().openai.throttled).toBe(1);
    // TCP Reno AIMD: window=2 -> +1/2=2.5 -> +1/2.5=2.9 -> +1/2.9=3.24 (floor=3)
    await wrapped.chat([{ role: "user", content: "hi" }]);
    await wrapped.chat([{ role: "user", content: "hi" }]);
    await wrapped.chat([{ role: "user", content: "hi" }]);
    expect(limiter.metrics().openai.window).toBeGreaterThanOrEqual(3);
  });
});

describe("V4.3 100-Agent Concurrency & Parallel Read-Only Tool Batching", () => {
  it("runs 100 simultaneous agents across 100 conversations with zero deadlocks, zero errors, and 100% completion", async () => {
    expect(MAX_CONCURRENT_AGENT_RUNS).toBe(128);
    const store = makeStore();
    await saveRecord(store, { type: "profile", data: { name: "小风", target_role: "AI 产品经理" } }, CTX);
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI 产品实习", status: "saved" } }, CTX);

    const limiter = new ModelCallLimiter(() => 16);
    let llmCalls = 0;
    const baseLlm: LlmClient = {
      provider: "fake",
      model: "fake-fast",
      async chat() { return null; },
      async *completeStream(req: ChatRequest): AsyncIterable<LlmStreamEvent> {
        const callNo = ++llmCalls;
        await new Promise((r) => setTimeout(r, 4));
        const hasToolReply = req.messages.some((m) => m.role === "tool");
        if (!hasToolReply) {
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-fast",
              content: "",
              reasoning: "",
              toolCalls: [{ id: `tc_${callNo}`, name: "overview", arguments: "{}", args: {} }],
              finishReason: "tool_calls",
              usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140, cached_input_tokens: 100, estimated: false },
            },
          };
          return;
        }
        const userMsg = req.messages.find((m) => m.role === "user")?.content ?? "";
        const text = `完成处理：${userMsg}`;
        yield { type: "text_delta", text };
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-fast",
            content: text,
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 180, output_tokens: 30, total_tokens: 210, cached_input_tokens: 160, estimated: false },
          },
        };
      },
    };

    const runtime = createAgentRuntime({
      store,
      runs: new SqliteAgentRunStore(store),
      llm: () => limitLlm(baseLlm, limiter, "normal"),
      maxConcurrentRuns: () => 128,
    });

    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        runtime.conversationTurn({ message: `并发任务 #${i}` }),
      ),
    );
    expect(results).toHaveLength(100);
    for (let i = 0; i < 100; i += 1) {
      expect(results[i].ok).toBe(true);
      expect(results[i].run.status).toBe("completed");
      expect(results[i].assistant_message).toContain(`并发任务 #${i}`);
    }
    expect(llmCalls).toBe(200);
    expect(storeCacheStats(store).hits).toBeGreaterThan(0);
    expect(limiter.metrics().fake.active).toBe(0);
  }, 30_000);

  it("executes consecutive read-only tool calls in parallel while serializing write barriers and preserving result order", async () => {
    const timeline: string[] = [];
    const readTool = (name: string): AgentTool => ({
      name,
      description: `read ${name}`,
      parameters: { type: "object", properties: {} },
      execute: async () => {
        timeline.push(`start:${name}`);
        await new Promise((r) => setTimeout(r, 30));
        timeline.push(`end:${name}`);
        return { text: JSON.stringify({ tool: name }), isError: false };
      },
    });
    const writeTool: AgentTool = {
      name: "save",
      description: "write barrier",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        timeline.push("start:save");
        await new Promise((r) => setTimeout(r, 10));
        timeline.push("end:save");
        return { text: JSON.stringify({ saved: true }), isError: false };
      },
    };

    const seenToolResults: Array<{ id: string; content: string }> = [];
    let turn = 0;
    const client: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(req: ChatRequest): AsyncIterable<LlmStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-1",
              content: "",
              reasoning: "",
              toolCalls: [
                { id: "c1", name: "overview", arguments: "{}", args: {} },
                { id: "c2", name: "search", arguments: "{}", args: {} },
                { id: "c3", name: "list", arguments: "{}", args: {} },
                { id: "c4", name: "save", arguments: "{}", args: {} },
                { id: "c5", name: "get", arguments: "{}", args: {} },
              ],
              finishReason: "tool_calls",
              usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70, estimated: false },
            },
          };
          return;
        }
        for (const m of req.messages) {
          if (m.role === "tool" && m.tool_call_id) {
            seenToolResults.push({ id: m.tool_call_id, content: String(m.content ?? "") });
          }
        }
        yield { type: "text_delta", text: "all done" };
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "all done",
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90, estimated: false },
          },
        };
      },
    };

    const t0 = performance.now();
    const res = await runAgentLoop({
      client,
      systemPrompt: `STATIC${PROMPT_CACHE_BOUNDARY}DYNAMIC`,
      messages: [{ role: "user", content: "parallel check" }],
      tools: [readTool("overview"), readTool("search"), readTool("list"), writeTool, readTool("get")],
      softLimit: 4,
      hardLimit: 6,
      streamGuard: false,
      compaction: false,
    });
    const elapsed = performance.now() - t0;

    expect(res.stopReason).toBe("stop");
    // 3 parallel reads (~30ms) + 1 serial write (~10ms) + 1 trailing read (~30ms) ≈ 70ms (serial would be >= 130ms)
    expect(elapsed).toBeLessThan(125);
    // First 3 read tools all started before any of them finished!
    expect(timeline.slice(0, 3)).toEqual(["start:overview", "start:search", "start:list"]);
    // Write barrier started strictly AFTER all 3 parallel reads ended, and ended BEFORE trailing get started!
    const writeStart = timeline.indexOf("start:save");
    const writeEnd = timeline.indexOf("end:save");
    expect(writeStart).toBeGreaterThan(timeline.indexOf("end:overview"));
    expect(writeStart).toBeGreaterThan(timeline.indexOf("end:search"));
    expect(writeStart).toBeGreaterThan(timeline.indexOf("end:list"));
    expect(timeline.indexOf("start:get")).toBeGreaterThan(writeEnd);
    // Exact tool_call_id order preserved!
    expect(seenToolResults.map((x) => x.id)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  });
});

describe("V4.3 Prefix-Stable Prompt Cache Engine", () => {
  it("keeps static prefix before PROMPT_CACHE_BOUNDARY 100% byte-identical across turns, queries, and store writes", async () => {
    const store = makeStore();
    const toolNames = ["overview", "search", "list", "get", "career_vault", "career_schedule"];
    const p1 = await agentSystemPrompt(store, { ...CTX, today: "2026-12-01" }, { tools: toolNames, skillTexts: ["帮我看看今天该投什么"], maxSteps: 12 });
    await saveRecord(store, { type: "job", data: { company: "拼多多", title: "AI 算法实习", status: "saved" } }, CTX);
    await saveRecord(store, { type: "memory", data: { title: "不接受外包岗位", confirmed: true, source: "user" } }, CTX);
    const p2 = await agentSystemPrompt(store, { ...CTX, today: "2026-12-02" }, { tools: toolNames, skillTexts: ["准备腾讯一面"], maxSteps: 12 });

    expect(p1).toContain(PROMPT_CACHE_BOUNDARY);
    expect(p2).toContain(PROMPT_CACHE_BOUNDARY);
    const s1 = splitPromptForCache(p1);
    const s2 = splitPromptForCache(p2);
    expect(s1.hasBoundary).toBe(true);
    expect(s1.staticPrefix).toBe(s2.staticPrefix);
    expect(s1.dynamicSuffix).not.toBe(s2.dynamicSuffix);
    expect(promptCacheKeyFor(s1.staticPrefix)).toBe(promptCacheKeyFor(s2.staticPrefix));
    expect(buildStaticPromptPrefix(toolNames, 12)).toBe(s1.staticPrefix);
  });

  it("emits Anthropic ephemeral cache_control blocks, preserves streaming/non-streaming cached usage, and falls back on 400", async () => {
    const endpoint = {
      provider: "custom",
      baseUrl: "https://api.anthropic.com",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      apiFormat: "anthropic" as const,
    };
    const prompt = `STATIC RULES${PROMPT_CACHE_BOUNDARY}TODAY=2026-12-01`;
    const req: ChatRequest = {
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: "hi" },
      ],
      tools: [{ name: "overview", description: "overview", parameters: { type: "object", properties: {} } }],
    };

    // 1. Non-streaming with cache_read_input_tokens
    const capturedBodies: Array<Record<string, any>> = [];
    const client = createLlmClient(endpoint, {
      fetch: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "cached reply" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1500, output_tokens: 40, cache_read_input_tokens: 1350, cache_creation_input_tokens: 150 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const resp = await client.complete(req);
    expect(capturedBodies[0].system).toEqual([
      { type: "text", text: "STATIC RULES", cache_control: { type: "ephemeral" } },
      { type: "text", text: "TODAY=2026-12-01" },
    ]);
    expect(capturedBodies[0].tools[0].cache_control).toEqual({ type: "ephemeral" });
    expect(resp.usage.cached_input_tokens).toBe(1350);
    expect(resp.usage.cache_creation_input_tokens).toBe(150);

    // 2. Streaming SSE preserves cache_read_input_tokens
    const sse = [
      `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1200, cache_read_input_tokens: 1100 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const streamClient = createLlmClient(endpoint, {
      fetch: async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });
    const events = await collectEvents(streamClient.completeStream(req));
    const done = events.at(-1);
    if (done?.type !== "done") throw new Error("expected done event");
    expect(done.result.content).toBe("hello");
    expect(done.result.usage.cached_input_tokens).toBe(1100);

    // 3. HTTP 400 compatibility fallback strips cache_control cleanly
    const retryBodies: Array<Record<string, any>> = [];
    const fallbackClient = createLlmClient(endpoint, {
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        retryBodies.push(body);
        if (retryBodies.length === 1) {
          return new Response(JSON.stringify({ error: { message: "unknown field cache_control" } }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "fallback ok" }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 5 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const fallbackResp = await fallbackClient.complete(req);
    expect(fallbackResp.content).toBe("fallback ok");
    expect(retryBodies).toHaveLength(2);
    expect(typeof retryBodies[1].system).toBe("string");
    expect(retryBodies[1].tools[0].cache_control).toBeUndefined();

    // 4. Multi-turn Anthropic request places 3rd rolling ephemeral breakpoint on trailing message block
    const multiBodies: Array<Record<string, any>> = [];
    const multiClient = createLlmClient(endpoint, {
      fetch: async (_url, init) => {
        multiBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "step 2 ok" }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 20, cache_read_input_tokens: 3820 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const multiResp = await multiClient.complete({
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: "分析岗位" },
        { role: "assistant", content: "", tool_calls: [{ id: "tc_1", type: "function", function: { name: "overview", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "tc_1", content: "{\"jobs\":{\"saved\":40}}" },
      ],
      tools: req.tools,
    });
    expect(multiResp.usage.cached_input_tokens).toBe(3820);
    expect(multiBodies[0].tools[0].cache_control).toEqual({ type: "ephemeral" });
    expect(multiBodies[0].system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(multiBodies[0].messages.at(-1).content.at(-1).cache_control).toEqual({ type: "ephemeral" });
  });

  it("emits OpenAI prompt_cache_key, parses cached_tokens / DeepSeek prompt_cache_hit_tokens, and retries on 400", async () => {
    const endpoint = {
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-4.1",
      apiFormat: "openai" as const,
    };
    const bodies: Array<Record<string, any>> = [];
    const client = createLlmClient(endpoint, {
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 920 } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const resp = await client.complete({
      messages: [{ role: "system", content: `S${PROMPT_CACHE_BOUNDARY}D` }, { role: "user", content: "hi" }],
      promptCacheKey: "offeru-v1-abc123",
    });
    expect(bodies[0].prompt_cache_key).toBe("offeru-v1-abc123");
    expect(resp.usage.cached_input_tokens).toBe(920);

    // DeepSeek prompt_cache_hit_tokens + 400 fallback for prompt_cache_key
    const dsBodies: Array<Record<string, any>> = [];
    const dsClient = createLlmClient(endpoint, {
      fetch: async (_url, init) => {
        dsBodies.push(JSON.parse(String(init?.body ?? "{}")));
        if (dsBodies.length === 1) {
          return new Response(JSON.stringify({ error: { message: "unrecognized field prompt_cache_key" } }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ds ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 800, completion_tokens: 10, total_tokens: 810, prompt_cache_hit_tokens: 760 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const dsResp = await dsClient.complete({
      messages: [{ role: "user", content: "hi" }],
      promptCacheKey: "offeru-v1-abc123",
    });
    expect(dsResp.content).toBe("ds ok");
    expect(dsResp.usage.cached_input_tokens).toBe(760);
    expect(dsBodies[1].prompt_cache_key).toBeUndefined();
  });
});

describe("V4.3 Hark Pro++ Scheduled Career Tasks (Core + Tool + HTTP + Sandbox)", () => {
  it("parses Chinese natural-language schedule instructions accurately", () => {
    const daily = parseScheduleInstruction("每天早上 9 点给我做今日求职简报", "2026-12-01T08:00:00");
    expect(daily.spec).toMatchObject({ cadence: "daily", time_of_day: "09:00", action_kind: "daily_briefing", next_run_at: "2026-12-01T09:00" });

    const weekdays = parseScheduleInstruction("工作日 9:30 初筛并聚焦今天最值得投的 2 个岗位", "2026-12-01T10:00:00");
    expect(weekdays.spec).toMatchObject({ cadence: "weekdays", time_of_day: "09:30", action_kind: "triage_focus", daily_focus_limit: 2 });

    const weekly = parseScheduleInstruction("每周五晚上 8 点做本周投递漏斗复盘", "2026-12-01T09:00:00");
    expect(weekly.spec).toMatchObject({ cadence: "weekly", day_of_week: 5, time_of_day: "20:00", action_kind: "weekly_review" });

    const interval = parseScheduleInstruction("每 6 小时检查一次笔面试倒计时提醒", "2026-12-01T09:00:00");
    expect(interval.spec).toMatchObject({ cadence: "interval_hours", interval_hours: 6, action_kind: "interview_countdown" });
  });

  it("supports full HTTP CRUD + Run lifecycle, built-in Agent career_schedule tool, and read_only sandbox guard", async () => {
    // Sandbox guard: list is read-only; create/run_now/delete are write actions
    expect(isReadOnlyCall("career_schedule", { action: "list" })).toBe(true);
    expect(isReadOnlyCall("career_schedule", { action: "create" })).toBe(false);
    expect(isReadOnlyCall("career_schedule", { action: "run_now" })).toBe(false);
    expect(isReadOnlyCall("career_schedule", { action: "delete" })).toBe(false);

    const store = makeStore();
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI 产品经理实习", status: "saved", score: 88, jd: "大模型 Agent 评测" } }, CTX);
    const app = createApp({ store, runtime: "node", storage: "sqlite" });

    // 1. Create via HTTP
    const createRes = await app.request("/api/agent/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "工作日 9:30 初筛并聚焦今天最值得投的 2 个岗位" }),
    });
    expect(createRes.status).toBe(200);
    const created = await createRes.json() as { schedule: { id: number; spec: { action_kind: string; enabled: boolean } } };
    expect(created.schedule.spec.action_kind).toBe("triage_focus");
    expect(created.schedule.spec.enabled).toBe(true);

    // 2. List via HTTP
    const listRes = await (await app.request("/api/agent/schedules")).json() as { schedules: Array<{ id: number }> };
    expect(listRes.schedules.map((s) => s.id)).toContain(created.schedule.id);

    // 3. Run immediately via HTTP
    const runRes = await (await app.request(`/api/agent/schedules/${created.schedule.id}/run`, { method: "POST" })).json() as {
      schedule: { spec: { run_count: number; last_summary: string } };
      summary: string;
    };
    expect(runRes.schedule.spec.run_count).toBe(1);
    expect(runRes.summary).toContain("今日聚焦");
    expect(runRes.schedule.spec.last_summary).toContain("今日聚焦");

    // 4. Toggle off via HTTP
    const toggleRes = await (await app.request(`/api/agent/schedules/${created.schedule.id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    })).json() as { schedule: { spec: { enabled: boolean } } };
    expect(toggleRes.schedule.spec.enabled).toBe(false);

    // 5. Built-in Agent tool career_schedule(create/list) via /api/tools/career_schedule
    const toolCreateRes = await app.request("/api/tools/career_schedule", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create", instruction: "每天早上 9 点给我做今日求职简报" }),
    });
    expect(toolCreateRes.status).toBe(200);
    const toolCreate = await toolCreateRes.json() as { schedule: { id: number } };
    const toolListRes = await app.request("/api/tools/career_schedule", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    const toolList = await toolListRes.json() as { schedules: Array<{ id: number }> };
    expect(toolList.schedules).toHaveLength(2);

    // 6. Delete via HTTP
    const delRes = await (await app.request(`/api/agent/schedules/${toolCreate.schedule.id}`, { method: "DELETE" })).json() as { deleted: number };
    expect(delRes.deleted).toBe(toolCreate.schedule.id);
  });
});
