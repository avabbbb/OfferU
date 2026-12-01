import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  LruCache,
  USER_ACTOR,
  createAgentRuntime,
  getHotCacheMetrics,
  overview,
  runAgentLoop,
  saveRecord,
  searchRecords,
  upsertPersonalSpecialty,
  withHotCache,
  type AgentTool,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { NodeAgentBoard } from "../src/routes/companion/agent-board";
import { NodeSuperAgentRuntime } from "../src/routes/companion/super-agent";
import { SqliteCoreStore } from "../src/store";

const CTX = { actor: USER_ACTOR, now: "2026-12-01T13:30:00", today: "2026-12-01" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

function tempDir(prefix = "offeru-v44-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSqlite(path = ":memory:"): SqliteCoreStore {
  const store = new SqliteCoreStore(path);
  cleanups.push(() => store.close());
  return store;
}

describe("V4.4 L1 HotCachedCoreStore, FastSearchIndex & LruCache", () => {
  it("LruCache enforces maxEntries, TTL expiry, byte budget, and tracks accurate stats", () => {
    let now = 1_000;
    const lru = new LruCache<string, string>({
      maxEntries: 3,
      ttlMs: 500,
      maxBytes: 100,
      estimateBytes: (v) => v.length * 2,
      now: () => now,
    });
    lru.set("a", "1234567890"); // 20 bytes
    lru.set("b", "1234567890");
    lru.set("c", "1234567890");
    expect(lru.get("a")).toBe("1234567890"); // promotes "a"
    lru.set("d", "1234567890"); // evicts "b"
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe("1234567890");
    now += 600; // expires all
    expect(lru.get("a")).toBeUndefined();
    expect(lru.stats().evictions).toBeGreaterThanOrEqual(1);
  });

  it("HotCachedCoreStore serves O(1) L1 hits, detects cross-process SQLite PRAGMA data_version writes, and stays linearizable on rollback", async () => {
    const dir = tempDir();
    const dbFile = join(dir, "shared.db");
    const rawA = makeSqlite(dbFile);
    const rawB = makeSqlite(dbFile);
    const hotA = withHotCache(rawA);

    await saveRecord(hotA, { type: "job", data: { company: "字节跳动", title: "AI 产品实习", status: "saved" } }, CTX);
    const j1 = await hotA.all("job");
    expect(j1).toHaveLength(1);
    const fetched = await hotA.get("job", j1[0].id);
    expect(fetched?.company).toBe("字节跳动");
    expect(getHotCacheMetrics(hotA).l1Hits).toBeGreaterThanOrEqual(1);
    // Warm derived epochCached consumers (searchRecords) before cross-connection write
    expect((await searchRecords(hotA, { query: "腾讯" })).items).toHaveLength(0);

    // Cross-process / separate-connection write via rawB must immediately invalidate hotA AND derived epoch caches!
    await saveRecord(rawB, { type: "job", data: { company: "腾讯", title: "大模型产品实习", status: "applied" } }, CTX);
    expect((await searchRecords(hotA, { query: "腾讯" })).items).toHaveLength(1);
    const j2 = await hotA.all("job");
    expect(j2).toHaveLength(2);
    expect(getHotCacheMetrics(hotA).externalInvalidations).toBeGreaterThanOrEqual(1);

    // Cross-connection write to `memory` followed by local write to `job` must NOT leave `memory` stale (P0-1 regression!)
    await hotA.all("memory"); // warm memory table (empty)
    await saveRecord(rawB, { type: "memory", data: { title: "跨连接写入记忆" } }, CTX);
    await saveRecord(hotA, { type: "job", data: { company: "美团", title: "AI 产品", status: "saved" } }, CTX);
    const memsAfter = await hotA.all("memory");
    expect(memsAfter.some((m) => m.title === "跨连接写入记忆")).toBe(true);

    // Transaction rollback must NOT leave ghost records in L1 cache
    await expect(
      hotA.transaction(async () => {
        await hotA.put("job", { company: "幽灵公司", title: "回滚岗位", status: "saved" }, { now: CTX.now });
        throw new Error("intentional rollback");
      }),
    ).rejects.toThrow("intentional rollback");
    const j3 = await hotA.all("job");
    expect(j3).toHaveLength(3);
    expect(j3.some((r) => r.company === "幽灵公司")).toBe(false);
  });

  it("FastSearchIndex matches CJK bigrams, ASCII terms, single-char queries, long documents (>1024 bigrams), and invalidates immediately after writes", async () => {
    const store = withHotCache(makeSqlite());
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI 产品经理实习", jd: "大模型 Agent 评测与数据飞轮" } }, CTX);
    await saveRecord(store, { type: "memory", data: { title: "主导 RAG 检索优化", body: "将召回准确率提升 18%，落地 Q 评估" } }, CTX);
    // Long document with >1,500 distinct bigrams and a unique needle at the very tail (P0-3b regression!)
    const longFiller = Array.from({ length: 1600 }, (_, i) => `词${String.fromCharCode(0x4e00 + (i % 1500))}${i}`).join(" ");
    await saveRecord(store, { type: "doc", data: { kind: "research", title: "超长岗位调研", body: `${longFiller} 尾部唯一目标词针脚XYZ` } }, CTX);

    const r1 = await searchRecords(store, { query: "Agent 评测" });
    expect(r1.items.map((i) => i.type)).toEqual(["job"]);
    expect(r1.items[0].snippet).toContain("Agent");

    // Long-doc tail keyword MUST NOT be silently dropped
    const rTail = await searchRecords(store, { query: "尾部唯一目标词针脚XYZ" });
    expect(rTail.items).toHaveLength(1);
    expect(rTail.items[0].type).toBe("doc");

    // Repeated query hits O(1) query LRU and mutating returned array must not corrupt cache (P1-2)
    const r2 = await searchRecords(store, { query: "Agent 评测" });
    expect(r2.items).toEqual(r1.items);
    r2.items.push({ type: "job", id: 99999, label: "mutated", snippet: "" });
    const r3 = await searchRecords(store, { query: "Agent 评测" });
    expect(r3.items).toHaveLength(1);

    // Single-char fallback
    const rSingle = await searchRecords(store, { query: "Q" });
    expect(rSingle.items.some((i) => i.type === "memory")).toBe(true);

    // Write immediately invalidates inverted index & query cache
    await saveRecord(store, { type: "job", data: { company: "阿里巴巴", title: "千问 AI Agent 评测产品", jd: "负责 Agent 评测" } }, CTX);
    const rAfter = await searchRecords(store, { query: "Agent 评测" });
    expect(rAfter.items).toHaveLength(2);
  });

  it("GET /api/agent/runtime/perf exposes live hot_cache, epoch_cache, and limiter telemetry", async () => {
    const store = makeSqlite();
    const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store) });
    await app.request("/api/tools/overview", { method: "POST", body: "{}" });
    const res = await app.request("/api/agent/runtime/perf");
    expect(res.status).toBe(200);
    const body = await res.json() as { hot_cache: { enabled: boolean }; epoch_cache: { epoch: number }; runtime: { features: { mid_turn_steer: boolean; idempotency: boolean } } };
    expect(body.hot_cache.enabled).toBe(true);
    expect(body.epoch_cache.epoch).toBeGreaterThanOrEqual(1);
    expect(body.runtime.features).toMatchObject({ mid_turn_steer: true, idempotency: true });
  });
});

describe("V4.4 Hark Agent Architecture: Mid-Turn Steering Preemption, Idempotency & Quote-Reply", () => {
  it("short-circuits remaining unexecuted tool calls in runAgentLoop when mid-turn steering arrives", async () => {
    const executed: string[] = [];
    let pendingSteers: Array<{ role: "user"; content: string }> = [];

    const makeWriteTool = (name: string): AgentTool => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => {
        executed.push(name);
        // Simulate user steering right after tool #1 executes!
        if (name === "save") {
          pendingSteers.push({ role: "user", content: "先等一下，只看字节和阿里两家，其余先不做" });
        }
        return { text: JSON.stringify({ ok: true, name }), isError: false };
      },
    });

    let turn = 0;
    let sawSteerOnTurn2 = false;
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
                { id: "c1", name: "save", arguments: "{}", args: {} },
                { id: "c2", name: "delete", arguments: "{}", args: {} },
                { id: "c3", name: "undo", arguments: "{}", args: {} },
              ],
              finishReason: "tool_calls",
              usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70, estimated: false },
            },
          };
          return;
        }
        sawSteerOnTurn2 = req.messages.some((m) => m.role === "user" && String(m.content).includes("只看字节和阿里"));
        // P0-4 regression: BOTH skipped tool calls c2 & c3 must carry the steering message (NOT Ask-paused)!
        const toolMsgs = req.messages.filter((m) => m.role === "tool");
        expect(toolMsgs).toHaveLength(3);
        expect(String(toolMsgs[1].content)).toContain("新转向引导");
        expect(String(toolMsgs[2].content)).toContain("新转向引导");
        expect(String(toolMsgs[2].content)).not.toContain("暂停等用户回答");
        yield { type: "text_delta", text: "收到，已按新方向只看字节和阿里。" };
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "收到，已按新方向只看字节和阿里。",
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100, estimated: false },
          },
        };
      },
    };

    const res = await runAgentLoop({
      client,
      systemPrompt: "STATIC",
      messages: [{ role: "user", content: "分析 5 家大厂" }],
      tools: [makeWriteTool("save"), makeWriteTool("delete"), makeWriteTool("undo")],
      softLimit: 4,
      hardLimit: 6,
      streamGuard: false,
      compaction: false,
      hasPendingSteering: () => pendingSteers.length > 0,
      takeSteering: () => pendingSteers.splice(0, pendingSteers.length),
    });

    expect(res.stopReason).toBe("stop");
    // Only tool #1 ran; tools #2 and #3 were immediately preempted by mid-turn steering!
    expect(executed).toEqual(["save"]);
    expect(sawSteerOnTurn2).toBe(true);
    expect(res.assistantText).toContain("只看字节和阿里");
  });

  it("supports Hark-style steer_if_busy, client idempotency_key deduplication, and quote-reply provenance over HTTP", async () => {
    const store = makeSqlite();
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let llmCalls = 0;

    const llm: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(req: ChatRequest): AsyncIterable<LlmStreamEvent> {
        llmCalls += 1;
        if (llmCalls === 1) {
          await turn1Gate;
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-1",
              content: "",
              reasoning: "",
              toolCalls: [{ id: "tc_ov", name: "overview", arguments: "{}", args: {} }],
              finishReason: "tool_calls",
              usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50, estimated: false },
            },
          };
          return;
        }
        const steered = req.messages.some((m) => m.role === "user" && String(m.content).includes("只看字节"));
        const text = steered ? "已转向：只看字节和阿里两家核心面试题。" : "默认回复";
        yield { type: "text_delta", text };
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: text,
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80, estimated: false },
          },
        };
      },
    };

    const app = createApp({
      store,
      runtime: "node",
      storage: "sqlite",
      agentRuns: new SqliteAgentRunStore(store),
      llm: () => llm,
    });

    const convId = "conv_v44_steer_test";

    // 1. Start Turn 1 (blocks on turn1Gate)
    const p1 = app.request("/api/agent/runtime/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "对比 5 家大厂面试", conversation_id: convId, idempotency_key: "idem-turn-1" }),
    });
    await new Promise((r) => setTimeout(r, 35));

    // 2. While Turn 1 is active, send a mid-turn steer via steer_if_busy=true -> 200 steered (NOT 409!)
    const steerRes = await app.request("/api/agent/runtime/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "只看字节和阿里两家", conversation_id: convId, steer_if_busy: true }),
    });
    expect(steerRes.status).toBe(200);
    const steerBody = await steerRes.json() as { ok: boolean; steered: boolean };
    expect(steerBody).toMatchObject({ ok: true, steered: true });

    // Release Turn 1 and wait for steered completion
    releaseTurn1();
    const res1 = await p1;
    expect(res1.status).toBe(200);
    const body1 = await res1.json() as { ok: boolean; assistant_message: string; reply_to_preview?: string };
    expect(body1.ok).toBe(true);
    expect(body1.assistant_message).toContain("只看字节和阿里");
    expect(body1.reply_to_preview).toContain("只看字节和阿里");

    // 3. Re-sending the exact same idempotency_key returns cached deduplicated result without calling LLM again!
    const callsBeforeDup = llmCalls;
    const dupRes = await app.request("/api/agent/runtime/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "对比 5 家大厂面试", conversation_id: convId, idempotency_key: "idem-turn-1" }),
    });
    expect(dupRes.status).toBe(200);
    const dupBody = await dupRes.json() as { deduplicated: boolean; assistant_message: string };
    expect(dupBody.deduplicated).toBe(true);
    expect(dupBody.assistant_message).toBe(body1.assistant_message);
    expect(llmCalls).toBe(callsBeforeDup);

    // 4. Persisted conversation preserves steered flag & quote-reply provenance!
    const savedConv = await (await app.request(`/api/agent/conversations/${convId}`)).json() as {
      messages: Array<{ role: string; steered?: boolean; reply_to_preview?: string }>;
    };
    expect(savedConv.messages.some((m) => m.role === "user" && m.steered === true)).toBe(true);
    expect(savedConv.messages.some((m) => m.role === "assistant" && m.reply_to_preview?.includes("只看字节"))).toBe(true);
  });
});

describe("V4.4 Next-Gen BYOA: 1-Shot Context Pack, Parallel Batch, Failover Super Agents, Specialty Sync & CLI", () => {
  it("NodeSuperAgentRuntime auto-fails over across healthy installed Agents with circuit-breaker cooldown", async () => {
    const bin = tempDir("byoa-bin-");
    const ext = process.platform === "win32" ? ".cmd" : "";
    for (const id of ["agy", "claude", "gemini"]) {
      const f = join(bin, `${id}${ext}`);
      writeFileSync(f, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
      chmodSync(f, 0o755);
    }

    let now = 10_000;
    const calls: string[] = [];
    const runtime = new NodeSuperAgentRuntime({
      env: { PATH: bin, ...(process.platform === "win32" ? { PATHEXT: ".cmd;.exe" } : {}) },
      now: () => now,
      invoke: async (desc) => {
        calls.push(desc.id);
        if (desc.id === "agy") throw new Error("quota exhausted");
        return { text: `ok from ${desc.id}`, executor: desc.id, origin: "external_agent", model: desc.name, tokens_used: 12, duration_ms: 15 };
      },
    });

    const listed = runtime.listExecutors();
    expect(listed.map((e) => e.id)).toContain("gemini");
    expect(listed.map((e) => e.id)).toContain("pi");
    expect(listed.filter((e) => e.available).map((e) => e.id)).toEqual(["agy", "claude", "gemini"]);

    // Call 1: agy fails -> automatically fails over to claude!
    const eng = runtime.engine("agy")!;
    const r1 = await eng.complete({ systemPrompt: "sys", userPrompt: "hi" });
    expect(r1.executor).toBe("claude");
    expect(calls).toEqual(["agy", "claude"]);

    // Call 2 within 30s cooldown: skips circuit-broken agy straight to claude!
    now += 5_000;
    const r2 = await eng.complete({ systemPrompt: "sys", userPrompt: "hi again" });
    expect(r2.executor).toBe("claude");
    expect(calls).toEqual(["agy", "claude", "claude"]);

    const after = runtime.listExecutors();
    expect(after.find((e) => e.id === "agy")?.health?.circuit_open).toBe(true);
    expect(after.find((e) => e.id === "claude")?.health?.successes).toBe(2);
  });

  it("supports HTTP BYOA context pack, parallel read / serial write batch, status, and specialty sync to external Agents", async () => {
    const home = tempDir("byoa-home-");
    const dataDir = tempDir("byoa-data-");
    const bin = tempDir("byoa-exe-");
    const ext = process.platform === "win32" ? ".cmd" : "";
    writeFileSync(join(bin, `codex${ext}`), process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");

    const board = new NodeAgentBoard({
      dataDir,
      home,
      env: { PATH: bin, ...(process.platform === "win32" ? { PATHEXT: ".cmd;.exe" } : {}) },
      toolCommand: "offeru-test",
      processListing: async () => "",
    });
    await board.connect("codex", "install");

    const store = makeSqlite();
    await saveRecord(store, { type: "profile", data: { name: "小风", target_role: "AI 产品经理" } }, CTX);
    const jobRes = await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI 产品实习", status: "saved", jd: "大模型 Agent" } }, CTX);
    const specRes = await upsertPersonalSpecialty(store, {
      title: "产品简历量化专长",
      when: "改产品简历时使用",
      body: "1. 先提炼业务指标与因果归因；2. 不编造数字。",
    }, CTX, null);
    // Activate specialty so sync-specialties exports it
    await saveRecord(store, {
      type: "doc",
      id: specRes.skill.id,
      data: { skill_spec: { ...specRes.skill.spec, status: "active" } },
    }, CTX);

    const superAgent = new NodeSuperAgentRuntime({
      env: { PATH: bin, ...(process.platform === "win32" ? { PATHEXT: ".cmd;.exe" } : {}) },
    });
    const app = createApp({ store, runtime: "node", storage: "sqlite", agentBoard: board, superAgent });

    // 1. GET /api/agent/byoa/context
    const ctxRes = await app.request(`/api/agent/byoa/context?job_id=${jobRes.record.id}&query=Agent`);
    expect(ctxRes.status).toBe(200);
    const ctxPack = await ctxRes.json() as { schema_version: string; active_job: { job: { company: string } }; specialties: unknown[]; vault: { total_files: number } };
    expect(ctxPack.schema_version).toBe("offeru.byoa.context.v1");
    expect(ctxPack.active_job.job.company).toBe("字节跳动");
    expect(ctxPack.specialties).toHaveLength(1);
    expect(ctxPack.vault.total_files).toBeGreaterThan(0);

    // 2. POST /api/agent/byoa/batch (3 parallel reads + 1 serial write + 1 trailing read)
    // SECURITY (P0-6): omitting X-OfferU-Actor defaults to AGENT_ACTOR (so confirmed: true is blocked for external agent!)
    const batchRes = await app.request("/api/agent/byoa/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        calls: [
          { id: "r1", tool: "overview" },
          { id: "r2", tool: "list", args: { type: "job" } },
          { id: "r3", tool: "career_vault", args: { action: "list" } },
          { id: "w1", tool: "save", args: { type: "memory", data: { title: "BYOA 批量写入事实" } } },
          { id: "r4", tool: "search", args: { query: "BYOA 批量写入" } },
          { id: "sec_check", tool: "save", args: { type: "memory", data: { title: "越权确认记忆", confirmed: true } } },
        ],
      }),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = await batchRes.json() as { ok: boolean; count: number; parallel_batches: number; results: Array<{ id: string; ok: boolean; result: any }> };
    expect(batchBody.count).toBe(6);
    expect(batchBody.parallel_batches).toBe(1);
    expect(batchBody.results.map((r) => r.id)).toEqual(["r1", "r2", "r3", "w1", "r4", "sec_check"]);
    expect(batchBody.results[3].ok).toBe(true);
    expect(batchBody.results[4].result.items.length).toBeGreaterThanOrEqual(1);
    // External BYOA Agent without X-OfferU-Actor must NOT silently inherit USER_ACTOR privileges!
    expect(batchBody.results[5].ok).toBe(false);

    // Unactivated `verified` specialty must NOT be synced to external Agent directories (C2 gate!)
    const unapprovedSpec = await upsertPersonalSpecialty(store, {
      title: "未启用草案专长",
      when: "测试门控",
      body: "不应自动同步。",
    }, CTX, null);
    await saveRecord(store, {
      type: "doc",
      id: unapprovedSpec.skill.id,
      data: { skill_spec: { ...unapprovedSpec.skill.spec, status: "verified" } },
    }, CTX);

    // 3. GET /api/agent/byoa/status
    const statusRes = await (await app.request("/api/agent/byoa/status")).json() as {
      failover_chain: string[];
      syncable_specialties: number;
      can_sync_specialties: boolean;
    };
    expect(statusRes.failover_chain).toEqual(["codex"]);
    expect(statusRes.syncable_specialties).toBe(1);
    expect(statusRes.can_sync_specialties).toBe(true);

    // 4. POST /api/agent/byoa/sync-specialties writes portable SKILL.md into codex skills dir
    const syncRes = await (await app.request("/api/agent/byoa/sync-specialties", { method: "POST" })).json() as {
      ok: boolean;
      synced_agents: string[];
      files_written: string[];
    };
    expect(syncRes.ok).toBe(true);
    expect(syncRes.synced_agents).toEqual(["codex"]);
    expect(syncRes.files_written).toHaveLength(1);
    expect(existsSync(syncRes.files_written[0])).toBe(true);
    expect(readFileSync(syncRes.files_written[0], "utf8")).toContain("产品简历量化专长");
  });

  it("CLI supports `offeru context`, `offeru batch`, and `offeru doctor --byoa` end-to-end", async () => {
    const dataDir = tempDir("byoa-cli-");
    const cliFile = resolve(__dirname, "../src/cli.ts");
    const runCli = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile(process.execPath, ["--import", "tsx", cliFile, ...args], {
        cwd: resolve(__dirname, ".."),
        env: { ...process.env, OFFERU_DATA_DIR: dataDir, OFFERU_DB_PATH: join(dataDir, "offeru.db") },
        timeout: 30_000,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        done({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) });
      });
    });

    const docRes = await runCli(["doctor", "--byoa"]);
    expect(docRes.code).toBe(0);
    const docJson = JSON.parse(docRes.out);
    expect(docJson.ok).toBe(true);
    expect(Array.isArray(docJson.byoa?.super_agents)).toBe(true);

    const batchRes = await runCli(["batch", JSON.stringify([
      { tool: "save", args: { type: "job", data: { company: "小红书", title: "AI 产品实习", jd: "社区搜索与推荐" } } },
      { tool: "overview" },
      { tool: "search", args: { query: "小红书" } },
    ])]);
    expect(batchRes.code).toBe(0);
    const batchJson = JSON.parse(batchRes.out);
    expect(batchJson.ok).toBe(true);
    expect(batchJson.count).toBe(3);
    const jobId = batchJson.results[0].result.record.id;

    const ctxRes = await runCli(["context", "--job", String(jobId), "--query", "小红书"]);
    expect(ctxRes.code).toBe(0);
    const ctxJson = JSON.parse(ctxRes.out);
    expect(ctxJson.schema_version).toBe("offeru.byoa.context.v1");
    expect(ctxJson.active_job.job.company).toBe("小红书");

    // REAL cross-process SQLite `PRAGMA data_version` freshness test (P1-4):
    // Open a live HotCachedCoreStore in THIS process, warm L1, then mutate via a separate OS CLI subprocess!
    const liveHot = withHotCache(makeSqlite(join(dataDir, "offeru.db")));
    expect((await liveHot.all("job")).length).toBe(1);
    const subWrite = await runCli(["tool", "save", JSON.stringify({ type: "job", data: { company: "跨进程测试公司", title: "AI 产品" } })]);
    expect(subWrite.code).toBe(0);
    const jobsAfterSubprocess = await liveHot.all("job");
    expect(jobsAfterSubprocess.some((j) => j.company === "跨进程测试公司")).toBe(true);
    expect(getHotCacheMetrics(liveHot).externalInvalidations).toBeGreaterThanOrEqual(1);
  }, 45_000);
});
