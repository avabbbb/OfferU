import { performance } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  agentSystemPrompt,
  createAgentRuntime,
  overview,
  saveRecord,
  searchRecords,
  MemoryAgentRunStore,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
} from "@offeru/core";
import { SqliteCoreStore } from "../src/store";
import { SqliteAgentRunStore } from "../src/agent-store";

const now = "2026-12-01T01:00:00+08:00";
const today = "2026-12-01";
const ctx = { actor: "你", now, today };

async function seedRealisticStore(store: SqliteCoreStore) {
  await saveRecord(store, {
    type: "profile",
    data: { name: "林小风", school: "复旦大学", major: "计算机科学", grad_year: 2027, target_role: "前端/AI应用研发", stage: "interviewing", phone: "13812345678", email: "xiaofeng.lin@example.com" },
  }, ctx);
  const statuses = ["saved", "applied", "test", "interview", "offer", "rejected"];
  const companies = ["字节跳动", "腾讯", "阿里巴巴", "美团", "小红书", "快手", "拼多多", "米哈游", "华为", "蚂蚁集团", "百度", "京东"];
  for (let i = 0; i < 120; i += 1) {
    const comp = companies[i % companies.length];
    const saved = await saveRecord(store, {
      type: "job",
      data: {
        company: `${comp}${Math.floor(i / companies.length) + 1}`,
        title: i % 2 === 0 ? "AI Agent 工程师实习生" : "全栈开发工程师（2027届校招）",
        status: statuses[i % statuses.length],
        city: i % 3 === 0 ? "上海" : i % 3 === 1 ? "北京" : "杭州",
        score: 65 + (i % 35),
        tags: ["TypeScript", "Agent", "高并发", `批次${i % 4}`],
        jd: `岗位职责：负责高并发 Agent 工作流与前端交互系统研发，优化 Prompt Cache 与内存性能。要求熟悉 TypeScript、React、SQLite、分布式系统。岗位编号 JD-${i}。`.repeat(8),
      },
    }, ctx);
    if (i < 60) {
      await saveRecord(store, {
        type: "event",
        data: { kind: i % 2 === 0 ? "interview" : "test", title: `${comp} 一面`, job_id: saved.record.id, at: `2026-12-${String((i % 20) + 1).padStart(2, "0")}T14:00`, done: i % 4 === 0 },
      }, ctx);
    }
    if (i < 40) {
      await saveRecord(store, {
        type: "doc",
        data: { kind: i === 0 ? "resume" : i % 3 === 0 ? "evaluation" : "research", job_id: i === 0 ? null : saved.record.id, title: i === 0 ? "主简历" : `${comp} 调研`, body: `# 简历与调研文档 ${i}\n负责核心引擎优化，QPS 提升 3 倍，内存下降 60%，支持 100 并发任务。\n`.repeat(15) },
      }, ctx);
    }
  }
  for (let i = 0; i < 100; i += 1) {
    await saveRecord(store, {
      type: "memory",
      data: {
        kind: i % 5 === 0 ? "preference" : i % 3 === 0 ? "project" : "skill",
        title: `核心经历与技能 #${i}`,
        body: `在项目 #${i} 中主导 TypeScript 并发引擎与缓存架构改造，P99 时延从 120ms 降至 1.2ms，联系邮箱 dev${i}@example.com，电话 139${String(10000000 + i)}。`,
        confirmed: i % 4 !== 0,
        source: "user",
        quote: `用户原话记录 ${i}`,
      },
    }, ctx);
  }
}

function forceGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc();
  }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const phase = process.env.BENCH_PHASE || "BEFORE_BASELINE";
  const outPath = process.env.BENCH_OUT || "";
  const store = new SqliteCoreStore(":memory:");
  const agentRuns = new SqliteAgentRunStore(store);
  await seedRealisticStore(store);

  // Warm one call
  await overview(store, ctx);

  // 1. Store read + overview + search latency (100 iterations)
  const overviewLat: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now();
    await overview(store, ctx);
    overviewLat.push(performance.now() - t0);
  }
  overviewLat.sort((a, b) => a - b);

  const searchLat: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now();
    await searchRecords(store, { query: "TypeScript 高并发 Agent" });
    searchLat.push(performance.now() - t0);
  }
  searchLat.sort((a, b) => a - b);

  const storeAllLat: number[] = [];
  for (let i = 0; i < 200; i += 1) {
    const t0 = performance.now();
    await store.all("job");
    storeAllLat.push(performance.now() - t0);
  }
  storeAllLat.sort((a, b) => a - b);

  // 2. Prompt assembly latency across 100 agents
  const promptLat: number[] = [];
  const prompts: string[] = [];
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now();
    const p = await agentSystemPrompt(store, ctx, {
      tools: ["overview", "search", "list", "get", "save", "delete", "undo", "changes"],
      skillTexts: ["请帮我分析这个岗位并优化简历"],
      activeJobId: (i % 10) + 2,
    });
    promptLat.push(performance.now() - t0);
    prompts.push(p);
  }
  promptLat.sort((a, b) => a - b);

  // 3. Multi-turn prefix stability & provider cache check + PII masking memory/time
  const seenRequests: ChatRequest[] = [];
  let turnCounter = 0;
  const multiTurnLlm: LlmClient = {
    provider: "anthropic",
    model: "claude-sonnet-4",
    async chat() { return "ok"; },
    async *completeStream(req: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seenRequests.push(req);
      turnCounter += 1;
      if (turnCounter <= 6) {
        yield {
          type: "done",
          result: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            content: "",
            reasoning: "",
            toolCalls: [
              { id: `call_${turnCounter}_a`, name: "get", arguments: JSON.stringify({ type: "job", id: 2 }), args: { type: "job", id: 2 } },
              { id: `call_${turnCounter}_b`, name: "search", arguments: JSON.stringify({ query: "TypeScript" }), args: { query: "TypeScript" } },
            ],
            finishReason: "tool_calls",
            usage: { input_tokens: 4000, output_tokens: 120, total_tokens: 4120, estimated: false },
          },
        };
      } else {
        yield { type: "text_delta", text: "分析完成，请联系 13812345678 或 xiaofeng.lin@example.com。" };
        yield {
          type: "done",
          result: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            content: "分析完成，请联系 13812345678 或 xiaofeng.lin@example.com。",
            reasoning: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { input_tokens: 4500, output_tokens: 80, total_tokens: 4580, estimated: false },
          },
        };
      }
    },
  };
  const hostSingle = createAgentRuntime({ store, runs: agentRuns, llm: () => multiTurnLlm, maxConcurrentRuns: 10 });
  const tMulti0 = performance.now();
  await hostSingle.conversationTurn({ message: "帮我检查电话 13812345678 和邮箱 xiaofeng.lin@example.com 对应的岗位进度" });
  const multiTurnMs = performance.now() - tMulti0;

  const turn1UserMsg = JSON.stringify(seenRequests[0]?.messages[1] ?? "");
  const turn2UserMsg = JSON.stringify(seenRequests[1]?.messages[1] ?? "");
  const piiPrefixStable = turn1UserMsg === turn2UserMsg;

  let commonPrefixLen = 0;
  const p0 = prompts[0] || "";
  const p1 = prompts[1] || "";
  while (commonPrefixLen < p0.length && commonPrefixLen < p1.length && p0[commonPrefixLen] === p1[commonPrefixLen]) {
    commonPrefixLen += 1;
  }

  // 4. 100-agent concurrent admission test
  const fastLlm: LlmClient = {
    provider: "mock",
    model: "mock-fast",
    async chat() { return "ok"; },
    async *completeStream(): AsyncIterable<LlmStreamEvent> {
      await new Promise((r) => setTimeout(r, 15));
      yield { type: "text_delta", text: "完成任务" };
      yield { type: "done", result: { provider: "mock", model: "mock-fast", content: "完成任务", reasoning: "", toolCalls: [], finishReason: "stop", usage: { input_tokens: 2000, output_tokens: 20, total_tokens: 2020, estimated: false } } };
    },
  };
  const host100 = createAgentRuntime({ store, runs: agentRuns, llm: () => fastLlm, maxConcurrentRuns: 100 });
  const t100Start = performance.now();
  const admitted100 = await Promise.allSettled(
    Array.from({ length: 100 }, (_, i) => host100.startRun({ message: `画布任务 #${i + 1}`, conversationId: `conv_canvas_${i + 1}` })),
  );
  const t100Ms = performance.now() - t100Start;
  const succeeded100 = admitted100.filter((r) => r.status === "fulfilled").length;
  const rejected100 = admitted100.filter((r) => r.status === "rejected").length;

  // 5. Memory footprint benchmark: 100 agent workloads (reads + prompts + 100 runs + conversation listing)
  forceGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const memRuns = new MemoryAgentRunStore();
  const memHost = createAgentRuntime({ store, runs: memRuns, llm: () => fastLlm, maxConcurrentRuns: 100 });
  let peakHeap = heapBefore;
  const memT0 = performance.now();
  const effectiveWaveSize = Math.max(1, memHost.maxConcurrentRuns());
  const totalAgents = 100;
  for (let start = 0; start < totalAgents; start += effectiveWaveSize) {
    const batch = Math.min(effectiveWaveSize, totalAgents - start);
    await Promise.all(
      Array.from({ length: batch }, (_, j) => {
        const idx = start + j;
        return memHost.conversationTurn({
          message: `用户画像 #${idx}：帮我评估岗位 #${(idx % 20) + 2} 并对比主简历与历史经历，联系邮箱 u${idx}@example.com`,
        });
      }),
    );
    const cur = process.memoryUsage().heapUsed;
    if (cur > peakHeap) peakHeap = cur;
  }
  const convListT0 = performance.now();
  const convs = await memHost.conversations.list();
  const convListMs = performance.now() - convListT0;
  const memTotalMs = performance.now() - memT0;
  const heapAfterBeforeGc = process.memoryUsage().heapUsed;
  forceGc();
  const heapAfterGc = process.memoryUsage().heapUsed;

  // 6. Store heavy read burst allocation (100 concurrent agents reading store + overview + prompts)
  forceGc();
  const burstHeapBefore = process.memoryUsage().heapUsed;
  const burstT0 = performance.now();
  const burstResults = await Promise.all(
    Array.from({ length: 100 }, async (_, i) => {
      const [ov, jobs, pr] = await Promise.all([
        overview(store, ctx),
        store.all("job"),
        agentSystemPrompt(store, ctx, {
          tools: ["overview", "search", "list", "get", "save", "delete", "undo", "changes"],
          skillTexts: ["简历优化"],
          activeJobId: (i % 5) + 2,
        }),
      ]);
      return { stage: ov.stage, jobCount: jobs.length, promptLen: pr.length };
    }),
  );
  const burstMs = performance.now() - burstT0;
  const burstHeapAfterBeforeGc = process.memoryUsage().heapUsed;
  forceGc();
  const burstHeapAfterGc = process.memoryUsage().heapUsed;
  void burstResults;

  const report = {
    phase,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    latencyMs: {
      storeAllJobP50: Number(percentile(storeAllLat, 50).toFixed(4)),
      storeAllJobP95: Number(percentile(storeAllLat, 95).toFixed(4)),
      overviewP50: Number(percentile(overviewLat, 50).toFixed(4)),
      overviewP95: Number(percentile(overviewLat, 95).toFixed(4)),
      searchP50: Number(percentile(searchLat, 50).toFixed(4)),
      searchP95: Number(percentile(searchLat, 95).toFixed(4)),
      promptAssemblyP50: Number(percentile(promptLat, 50).toFixed(4)),
      promptAssemblyP95: Number(percentile(promptLat, 95).toFixed(4)),
      multiTurnRunMs: Number(multiTurnMs.toFixed(3)),
      convList100Ms: Number(convListMs.toFixed(3)),
      workload100AgentsTotalMs: Number(memTotalMs.toFixed(2)),
      canvas100BurstReadMs: Number(burstMs.toFixed(3)),
    },
    promptCache: {
      piiPrefixStableAcrossTurns: piiPrefixStable,
      sharedPrefixCharsAcrossJobs: commonPrefixLen,
      totalPromptChars: p0.length,
      sharedPrefixRatio: Number((commonPrefixLen / Math.max(1, p0.length)).toFixed(4)),
      hasCacheHints: Boolean((seenRequests[0] as { cacheHints?: unknown } | undefined)?.cacheHints),
    },
    concurrency100Canvas: {
      requestedSimultaneous: 100,
      effectiveLimit: host100.maxConcurrentRuns(),
      succeeded: succeeded100,
      rejected: rejected100,
      wallClockMs: Number(t100Ms.toFixed(2)),
    },
    memoryBytes: {
      agent100HeapBefore: heapBefore,
      agent100PeakDeltaBytes: Math.max(0, peakHeap - heapBefore),
      agent100UncollectedChurnBytes: Math.max(0, heapAfterBeforeGc - heapBefore),
      agent100RetainedDeltaBytes: Math.max(0, heapAfterGc - heapBefore),
      burst100ReadChurnBytes: Math.max(0, burstHeapAfterBeforeGc - burstHeapBefore),
      burst100ReadRetainedBytes: Math.max(0, burstHeapAfterGc - burstHeapBefore),
      conversationsCount: convs.length,
    },
  };

  console.log(JSON.stringify(report, null, 2));
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));
  }
  store.close();
}

main().catch((err) => { console.error(err); process.exit(1); });
