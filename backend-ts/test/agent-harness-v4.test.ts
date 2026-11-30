// Contract & real-HTTP tests for V4.1 Agent Harness upgrades:
//  1. Executable Workflow Skills (triage_jobs, run_role_intelligence, tailor_resume_grounded, sync_inbox_emails)
//     across HTTP /api/tools/:name, Built-in Agent runs, and read_only sandbox boundaries.
//  2. Hybrid Context Compaction (rolling prose folding + Working Memory Digest + role alternation + tool pairing).
//  3. Relevance-Ranked Top-K Memory Retrieval (surfaces relevant old memories above 70+ newer unrelated ones).

import { afterEach, describe, expect, it } from "vitest";
import {
  USER_ACTOR,
  agentSystemPrompt,
  compactSession,
  compactSessionHybrid,
  compactionPolicyFor,
  hierarchicalMemoryIndex,
  isReadOnlyCall,
  saveRecord,
  type ChatMessage,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
  type ParsedToolCall,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

type ScriptedTurn = {
  text?: string;
  calls?: Array<{ name: string; args: Record<string, unknown> }>;
};

function makeScriptedLlm(
  turns: ScriptedTurn[],
  chatReplies: string[] = [],
  seen: ChatRequest[] = [],
): LlmClient {
  return {
    provider: "fake",
    model: "fake-harness",
    async chat() {
      return chatReplies.shift() ?? "{}";
    },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seen.push(request);
      const turn = turns.shift() ?? { text: "完成。" };
      const toolCalls: ParsedToolCall[] = (turn.calls ?? []).map((call, i) => ({
        id: `call_${seen.length}_${i}`,
        name: call.name,
        arguments: JSON.stringify(call.args),
        args: call.args,
      }));
      if (turn.text) yield { type: "text_delta", text: turn.text };
      yield {
        type: "done",
        result: {
          provider: "fake",
          model: "fake-harness",
          content: turn.text ?? "",
          reasoning: "",
          toolCalls,
          finishReason: toolCalls.length ? "tool_calls" : "stop",
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30, estimated: false },
        },
      };
    },
  };
}

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});

const ctx = { actor: USER_ACTOR, now: "2026-11-30T16:00:00", today: "2026-11-30" };

describe("Executable Workflow Skills (HTTP + Built-in Agent + Sandbox)", () => {
  it("enforces read_only sandbox: allows triage_jobs, blocks write workflows", async () => {
    expect(isReadOnlyCall("triage_jobs")).toBe(true);
    expect(isReadOnlyCall("run_role_intelligence")).toBe(false);
    expect(isReadOnlyCall("tailor_resume_grounded")).toBe(false);
    expect(isReadOnlyCall("sync_inbox_emails")).toBe(false);

    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    await saveRecord(store, {
      type: "job",
      data: { company: "字节跳动", title: "AI Agent 产品实习生", status: "saved", jd: "负责 AI Agent 工作流评测与产品设计，2026 届实习" },
    }, ctx);

    const seen: ChatRequest[] = [];
    const llm = makeScriptedLlm([
      { calls: [{ name: "triage_jobs", args: { daily_focus_limit: 2 } }] },
      { calls: [{ name: "sync_inbox_emails", args: { emails: [{ subject: "面试邀请", text: "字节跳动一面 12月5日 14:00" }] } }] },
      { text: "已只读初筛，写入被沙箱拦截。" },
    ], [], seen);

    const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store), llm: () => llm });
    const res = await app.request("/api/agent/runtime/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "先只读帮我初筛岗位", sandbox: "read_only" }),
    });
    expect(res.status).toBe(200);

    const toolMessages = seen[2].messages.filter((m) => m.role === "tool").map((m) => JSON.parse(String(m.content)));
    expect(toolMessages[0]).toMatchObject({ daily_focus_limit: 2, total_saved_jobs: 1 });
    expect(toolMessages[1]).toMatchObject({ ok: false, error: { code: "read_only" } });
    // Only the initial job save exists; no writes during read_only run.
    expect((await store.changes(10)).length).toBe(1);
  });

  it("built-in Agent executes run_role_intelligence → tailor_resume_grounded → sync_inbox_emails end-to-end", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);

    await saveRecord(store, { type: "profile", data: { name: "林知远", city: "北京" } }, ctx);
    const mem = await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "多步 Agent 评测集与归因",
        body: "独立搭建 120 条评测用例并建立失败归因闭环，将任务完成率提升 18%。",
        quote: "我做了 120 条评测用例，任务完成率涨了 18%",
        confirmed: true,
      },
    }, ctx);
    const job = await saveRecord(store, {
      type: "job",
      data: {
        company: "米哈游",
        title: "AI Agent 产品实习生",
        status: "applied",
        jd: "负责 AI Agent 工作流设计、评测集构建与坏例归因分析，配合工程团队推进效果迭代，面向校招与实习生。",
      },
    }, ctx);

    const riJson = JSON.stringify({
      common_ground: [{ skill: "Agent 评测与坏例归因", frequency: "高频", evidence_examples: ["S1"] }],
      role_delta: [{ skill: "多步工作流产品设计", why_differentiating: "强调端到端产品闭环", is_inference: true }],
      senior_benchmark: [{ level: "+1", capability: "评测驱动迭代", authentic_phrasing: "以离线基准和坏例归因驱动工作流版本迭代" }],
      evidence_gaps: [],
    });
    const tailorJson = JSON.stringify({
      quadrant_mapping: [
        {
          requirement: "Agent 评测与坏例归因",
          quadrant: "full_match",
          matched_memory_ids: [mem.record.id],
          authentic_phrasing: `独立搭建 120 条评测用例并建立失败归因闭环，将任务完成率提升 18%（基于 #${mem.record.id}）`,
          risk_note: "",
        },
      ],
      tailored_bullets: [
        "独立搭建 120 条 Agent 评测用例并建立失败归因闭环，推动任务完成率提升 18%",
      ],
      socratic_asks: [],
    });

    const seen: ChatRequest[] = [];
    const llm = makeScriptedLlm(
      [
        { calls: [{ name: "run_role_intelligence", args: { job_id: job.record.id } }] },
        { calls: [{ name: "tailor_resume_grounded", args: { job_id: job.record.id } }] },
        {
          calls: [{
            name: "sync_inbox_emails",
            args: {
              emails: [{
                id: "email_mhy_1",
                from: "米哈游校招 <hr@mihoyo.com>",
                subject: "【米哈游】AI Agent 产品实习生一面面试邀请",
                date: "2026-11-30T14:00:00+08:00",
                text: "同学你好，诚邀参加米哈游 AI Agent 产品实习生一面，时间 2026年12月2日 15:00，会议链接 https://meeting.tencent.com/dm/abc123",
              }],
            },
          }],
        },
        { text: "已完成岗位情报、证据约束简历定制与面试邀约归档。" },
      ],
      [riJson, tailorJson],
      seen,
    );

    const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store), llm: () => llm });
    const res = await app.request("/api/agent/runtime/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "帮我做米哈游的岗位情报、定制简历并归档这封面试邮件" }),
    });
    expect(res.status).toBe(200);

    const replies = seen[3].messages.filter((m) => m.role === "tool").map((m) => JSON.parse(String(m.content)));
    expect(replies[0]).toMatchObject({ doc_id: expect.any(Number) });
    expect(replies[1]).toMatchObject({
      reused_role_intelligence: true,
      resume_doc_id: expect.any(Number),
      status: "ready_for_review",
    });
    expect(replies[1].rubric.fact_veto_triggered).toBe(false);
    expect(replies[2]).toMatchObject({ scanned_count: 1, updated_count: 1 });
    expect(replies[2].items[0]).toMatchObject({ intent: "interview_invite", after_status: "interview" });

    // Verify official resume doc and interview event were persisted in store.
    const resumeDoc = await store.get("doc", replies[1].resume_doc_id);
    expect(resumeDoc?.kind).toBe("resume");
    expect(String(resumeDoc?.body)).toContain("120 条");
    const updatedJob = await store.get("job", job.record.id);
    expect(updatedJob?.status).toBe("interview");

    // Also verify HTTP /api/tools/triage_jobs works directly over HTTP on unapplied saved jobs.
    await saveRecord(store, {
      type: "job",
      data: { company: "智谱", title: "AI Agent 评测产品实习生", status: "saved", jd: "负责评测集构建与效果迭代" },
    }, ctx);
    const triageRes = await app.request("/api/tools/triage_jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ daily_focus_limit: 2 }),
    });
    expect(triageRes.status).toBe(200);
    const triageData = await triageRes.json() as { daily_focus_limit: number; total_saved_jobs: number };
    expect(triageData).toMatchObject({ daily_focus_limit: 2, total_saved_jobs: 1 });
  });
});

describe("Hybrid Context Compaction (long plain-text conversations + tool integrity)", () => {
  it("folds long pure-prose conversations into a Working Memory Digest while keeping role alternation and tool pairing", async () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "我要规划 2026 秋招 AI Agent 产品岗策略，目标优先头部大厂。" },
      { role: "assistant", content: "好的，我们先盘点你的核心项目 #12 和 #18。" },
    ];
    for (let i = 1; i <= 18; i += 1) {
      messages.push({
        role: "user",
        content: `第 ${i} 轮讨论：我决定以后简历不要写空泛套话，优先突出评测闭环 18% 提升和岗位 #${i} 的差异化匹配？${"细节背景说明".repeat(80)}`,
      });
      messages.push({
        role: "assistant",
        content: `第 ${i} 轮建议：已记录你的偏好，下一步围绕岗位 #${i} 准备针对性案例。${"展开分析说明".repeat(90)}`,
      });
    }
    // Mix in an atomic tool batch near the end to guarantee pairing is never split.
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: "tc_1", type: "function", function: { name: "get", arguments: "{\"type\":\"job\",\"id\":1}" } }],
    });
    messages.push({ role: "tool", tool_call_id: "tc_1", name: "get", content: "{\"id\":1,\"title\":\"AI PM\"}" });
    messages.push({ role: "user", content: "现在帮我总结下一步行动。" });

    const policy = compactionPolicyFor(12_000);
    const out = compactSession(messages, 1_000, policy);
    expect(out.compacted).toBe(true);
    expect(out.foldedProse).toBeGreaterThanOrEqual(10);
    expect(out.after).toBeLessThan(out.before);
    expect(out.messages[0]).toEqual(messages[0]);
    expect(out.messages[out.messages.length - 1]).toEqual(messages[messages.length - 1]);
    expect(out.ledger).toContain("工作记忆摘要");
    expect(out.ledger).toContain("18%");
    expect(out.ledger).toContain("#12");

    // Verify zero orphaned tool results and zero consecutive user/user messages.
    for (let i = 0; i < out.messages.length; i += 1) {
      if (i > 0) expect(!(out.messages[i - 1].role === "user" && out.messages[i].role === "user")).toBe(true);
      if (out.messages[i].role === "tool") {
        expect(out.messages[i - 1].role).toBe("assistant");
        expect(out.messages[i - 1].tool_calls?.some((c) => c.id === out.messages[i].tool_call_id)).toBe(true);
      }
    }

    // Async hybrid wrapper supports LLM summarizer refinement and graceful fallback.
    const refined = await compactSessionHybrid(messages, 1_000, {
      policy,
      summarizeProse: async () => "目标：AI Agent 产品岗；约束：禁空泛套话；已对齐 18% 评测提升。",
    });
    expect(refined.ledger).toContain("禁空泛套话");

    const fallback = await compactSessionHybrid(messages, 1_000, {
      policy,
      summarizeProse: async () => { throw new Error("upstream timeout"); },
    });
    expect(fallback.ledger).toContain("工作记忆摘要");
  });
});

describe("Relevance-Ranked Top-K Memory Retrieval", () => {
  it("surfaces a relevant older memory into the system prompt ahead of 70+ newer unrelated memories", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);

    const target = await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "分布式向量召回与 Milvus 索引优化",
        body: "优化 HNSW 索引参数，将 P99 检索延迟从 180ms 压到 42ms。",
        tags: ["Milvus", "向量检索", "召回"],
        confirmed: true,
      },
    }, ctx);

    for (let i = 1; i <= 72; i += 1) {
      await saveRecord(store, {
        type: "memory",
        data: {
          kind: "note",
          title: `常规校园社团活动记录 ${i}`,
          body: `协助组织第 ${i} 期线下宣讲会签到与场地布置。`,
          confirmed: true,
        },
      }, ctx);
    }

    // Without query, old memory #1 is cut off beyond maxLines=30.
    const plainIndex = await hierarchicalMemoryIndex(store, null, 30, 3200);
    expect(plainIndex).not.toContain(`#${target.record.id} `);

    // With queryTexts matching Milvus / 向量检索, old memory surfaces straight to the top!
    const rankedIndex = await hierarchicalMemoryIndex(store, null, 30, 3200, ["准备向量检索和 Milvus 索引优化的面试深挖"]);
    expect(rankedIndex).toContain(`#${target.record.id} `);
    expect(rankedIndex.indexOf(`#${target.record.id} `)).toBeLessThan(rankedIndex.indexOf("常规校园社团活动记录 72"));

    // And agentSystemPrompt wires options.skillTexts automatically into relevance-ranked recall.
    const prompt = await agentSystemPrompt(store, ctx, {
      skillTexts: ["请结合我之前的 Milvus 向量召回项目准备一面"],
    });
    expect(prompt).toContain(`#${target.record.id} `);
  });
});
