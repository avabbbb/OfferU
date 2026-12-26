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
    // Emails the Agent supplies never write on their own (W1-4): the invite waits for the user.
    expect(replies[2]).toMatchObject({ scanned_count: 1, updated_count: 0 });
    expect(replies[2].items[0]).toMatchObject({ intent: "interview_invite", needs_confirmation: true, confirmation_kind: "agent_supplied", proposed_status: "interview" });

    // Verify official resume doc and interview event were persisted in store.
    const resumeDoc = await store.get("doc", replies[1].resume_doc_id);
    expect(resumeDoc?.kind).toBe("resume");
    expect(String(resumeDoc?.body)).toContain("120 条");
    const updatedJob = await store.get("job", job.record.id);
    expect(updatedJob?.status).toBe("applied");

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

describe("Hark for Career: Remaining Workflows, Obsidian Career Vault & Hark Specialties", () => {
  it("runs discover_opportunities, prepare_interview, debrief_interview, and career_vault over real HTTP & sandbox", async () => {
    expect(isReadOnlyCall("discover_opportunities")).toBe(true);
    expect(isReadOnlyCall("prepare_interview")).toBe(true);
    expect(isReadOnlyCall("career_vault")).toBe(true);
    expect(isReadOnlyCall("debrief_interview")).toBe(false);
    expect(isReadOnlyCall("career_specialty", { action: "list" })).toBe(true);
    expect(isReadOnlyCall("career_specialty", { action: "export" })).toBe(true);
    expect(isReadOnlyCall("career_specialty", { action: "draft" })).toBe(false);

    const store = new SqliteCoreStore(":memory:");
    stores.push(store);

    await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "RAG 召回评测框架", body: "构建 80 题离线评测集，将引用准确率从 72% 提到 91%。", confirmed: true },
    }, ctx);
    const job = await saveRecord(store, {
      type: "job",
      data: {
        company: "月之暗面",
        title: "AI Agent 产品实习生",
        status: "interview",
        url: "https://jobs.kimi.com/post/1",
        jd: "负责长上下文与 Agent 产品设计、评测与迭代。",
      },
    }, ctx);
    const review = await saveRecord(store, {
      type: "doc",
      data: {
        kind: "review",
        job_id: job.record.id,
        company: "月之暗面",
        role: "AI Agent 产品实习生",
        round_label: "一面",
        title: "月之暗面一面复盘",
        body: "被追问了在线 A/B 分流设计，这块当时只讲了离线评测，另外提到了我做过 Redis 缓存优化。",
        questions: [{ question: "离线评测和线上 A/B 怎么衔接？", answer: "主要做了离线评测", reflection: "缺少线上实验设计案例" }],
      },
    }, ctx);

    const debriefJson = JSON.stringify({
      expression_gaps: [{ topic: "项目取舍说明", observation: "缺少失败案例阐述", drill: "用背景-取舍-指标三段重述" }],
      evidence_gaps: [{ requirement: "在线 A/B 衔接", missing_proof: "缺少线上实验指标", question_for_candidate: "是否有小流量灰度数据？" }],
      skill_gaps: [{ skill: "线上 A/B 实验设计", severity: "high", learning_action: "补齐样本量估算与护栏指标清单" }],
      external_factors: [],
      candidate_fact_drafts: [{ title: "Redis 缓存延迟优化", body: "在实习项目中通过 Redis 缓存降低接口 P99 延迟" }],
    });

    const fakeSearch = {
      available: true,
      name: "fake-search",
      async search() {
        return [
          { title: "月之暗面 AI Agent 实习", url: "https://jobs.kimi.com/post/1", snippet: "已收藏重复岗", engine: "fake" },
          { title: "BOSS直聘 AI 产品", url: "https://www.zhipin.com/job_detail/99.html", snippet: "风控平台必须跳过", engine: "fake" },
          { title: "Anthropic AI Product Intern", url: "https://careers.anthropic.com/jobs/42", snippet: "公开官方招聘页", engine: "fake" },
        ];
      },
    };

    const llm = makeScriptedLlm([], [debriefJson]);
    const app = createApp({
      store,
      runtime: "node",
      storage: "sqlite",
      agentRuns: new SqliteAgentRunStore(store),
      llm: () => llm,
      search: () => fakeSearch,
    });

    // 1. discover_opportunities strips BOSS (at webSearch/discovery boundary) & deduplicates saved job
    const discRes = await app.request("/api/tools/discover_opportunities", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries: ["AI Agent 产品 官网招聘"] }),
    });
    expect(discRes.status).toBe(200);
    const disc = await discRes.json() as { skipped_restricted_count: number; skipped_duplicate_count: number; candidates: Array<{ url: string; already_saved: boolean }> };
    expect(disc.skipped_restricted_count).toBe(1);
    expect(disc.skipped_duplicate_count).toBe(1);
    expect(disc.candidates.filter((c) => !c.already_saved).map((c) => c.url)).toEqual(["https://careers.anthropic.com/jobs/42"]);
    expect(disc.candidates.some((c) => c.url.includes("zhipin.com"))).toBe(false);

    // 2. prepare_interview reuses confirmed evidence & past review
    const prepRes = await app.request("/api/tools/prepare_interview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: job.record.id }),
    });
    expect(prepRes.status).toBe(200);
    const prep = await prepRes.json() as { confirmed_evidence_ids: number[]; past_review_ids: number[]; focus_areas: Array<{ source: string }> };
    expect(prep.confirmed_evidence_ids.length).toBeGreaterThan(0);
    expect(prep.past_review_ids).toContain(review.record.id);
    expect(prep.focus_areas.some((a) => a.source === "past_review")).toBe(true);

    // 3. debrief_interview runs 4-dim attribution & stages candidate fact strictly as unconfirmed
    const debriefRes = await app.request("/api/tools/debrief_interview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ review_id: review.record.id }),
    });
    expect(debriefRes.status).toBe(200);
    const debrief = await debriefRes.json() as { skill_gaps: unknown[]; proposed_fact_memory_ids: number[] };
    expect(debrief.skill_gaps.length).toBe(1);
    expect(debrief.proposed_fact_memory_ids.length).toBe(1);
    const stagedMem = await store.get("memory", debrief.proposed_fact_memory_ids[0]);
    expect(stagedMem?.confirmed).toBe(false);

    // 4. career_vault supports list / plain search / on-demand read + Obsidian backlinks
    const vaultSearchRes = await app.request("/api/tools/career_vault", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "search", query: "离线评测 91%" }),
    });
    expect(vaultSearchRes.status).toBe(200);
    const vaultSearch = await vaultSearchRes.json() as { hits: Array<{ path: string; wikilink: string }> };
    expect(vaultSearch.hits.length).toBeGreaterThan(0);
    expect(vaultSearch.hits[0].wikilink).toMatch(/^\[\[记忆\//);

    const vaultListRes = await app.request("/api/tools/career_vault", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list", job_id: job.record.id }),
    });
    const vaultList = await vaultListRes.json() as { files: Array<{ path: string }> };
    const jobMd = vaultList.files.find((f) => f.path.endsWith("/岗位.md"));
    expect(jobMd).toBeTruthy();

    const vaultReadRes = await app.request("/api/tools/career_vault", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read", path: jobMd!.path }),
    });
    expect(vaultReadRes.status).toBe(200);
    const vaultRead = await vaultReadRes.json() as { content: string; linked_files: Array<{ path: string }> };
    expect(vaultRead.content).toContain("长上下文与 Agent 产品设计");
    expect(vaultRead.linked_files.some((f) => f.path.includes("面试") || f.path.includes("复盘"))).toBe(true);
  });

  it("supports Hark Specialties natural-language create -> modify v2 -> A/B verify -> user activate -> 1-click rollback to v1", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);

    const verifyLlm = makeScriptedLlm([], [
      JSON.stringify({
        skill_id: "bigtech-pm-resume-review",
        title: "大厂产品简历审查法",
        when: "改写产品简历前先核查量化指标与空话",
        keywords: ["产品简历", "量化指标", "去空话"],
        example: "用大厂产品简历审查法帮我改这份简历",
        body: "- 第1步：先列 3 条可量化指标\n- 第2步：去掉空话套话并逐条对照档案事实",
      }),
      "基线普通回答",
      "按个人专长：先列 3 条可量化项目指标，再附上真实反问清单。",
      JSON.stringify({ baseline_hits: [], candidate_hits: ["每次改产品简历都先列 3 条可量化指标"] }),
    ]);
    const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store), llm: () => verifyLlm });

    // 1. Create v1 specialty in natural language (deterministic works even without LLM, or via HTTP route)
    const v1Res = await app.request("/api/agent/rsi/specialties", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "大厂产品简历审查法",
        instruction: "每次改产品简历都先列 3 条可量化指标；去掉空话套话。",
      }),
    });
    expect(v1Res.status).toBe(200);
    const v1 = await v1Res.json() as { skill: { id: number; body: string; spec: { version: number; status: string; skill_id: string } } };
    expect(v1.skill.spec.version).toBe(1);
    expect(v1.skill.spec.status).toBe("draft");

    // 2. Security gate: Agent cannot self-activate, and unverified draft cannot be activated
    const agentAct = await app.request(`/api/agent/rsi/skills/${v1.skill.id}/activate`, {
      method: "POST",
      headers: { "x-offeru-actor": encodeURIComponent("助手") },
    });
    expect(agentAct.status).toBe(403);
    const unverifiedAct = await app.request(`/api/agent/rsi/skills/${v1.skill.id}/activate`, { method: "POST" });
    expect(unverifiedAct.status).toBe(409);

    // 3. Edit into v2 (preserves v1 body for rollback)
    const v2Res = await app.request("/api/agent/rsi/specialties", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        doc_id: v1.skill.id,
        body: "- 第1步：先列 3 条可量化指标\n- 第2步：补充目标岗位反问清单",
      }),
    });
    expect(v2Res.status).toBe(200);
    const v2 = await v2Res.json() as { skill: { id: number; body: string; spec: { version: number; previous_body: string | null } } };
    expect(v2.skill.spec.version).toBe(2);
    expect(v2.skill.spec.previous_body).toBe(v1.skill.body);

    // 4. Verify via A/B eval, user activates v2, then 1-click rollback restores v1 body & version
    const verifyRes = await app.request(`/api/agent/rsi/skills/${v1.skill.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rubric: ["每次改产品简历都先列 3 条可量化指标"] }),
    });
    expect(verifyRes.status).toBe(200);
    const actRes = await app.request(`/api/agent/rsi/skills/${v1.skill.id}/activate`, { method: "POST" });
    expect(actRes.status).toBe(200);
    expect((await actRes.json() as { skill: { spec: { status: string } } }).skill.spec.status).toBe("active");

    const rbRes = await app.request(`/api/agent/rsi/skills/${v1.skill.id}/rollback`, { method: "POST" });
    expect(rbRes.status).toBe(200);
    const rb = await rbRes.json() as { skill: { body: string; spec: { version: number; status: string } } };
    expect(rb.skill.spec.version).toBe(1);
    expect(rb.skill.body).toBe(v1.skill.body);

    // 5. Export portable SKILL.md via career_specialty tool
    const expRes = await app.request("/api/tools/career_specialty", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "export", skill_id: v1.skill.spec.skill_id }),
    });
    expect(expRes.status).toBe(200);
    const exp = await expRes.json() as { markdown: string };
    expect(exp.markdown).toContain("大厂产品简历审查法");
  });
});
