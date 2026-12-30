// 「压缩上下文」工具（2026-12-18）：compact_context 是 Agent 自己能调的工具；每轮把用量 / 上限告诉 Agent；
// 用户点用量环走同一套压缩（下一步之前执行）；接近窗口上限时系统兜底自动压缩一次。
// 压缩必须保留：事实门证据（已确认记忆原文）、待用户回答的追问、用户说过的话（含已确认的决定）、最近几轮原文。
// 每次压缩在 trace 里记下是谁触发的：agent / user / system。

import {
  COMPACT_CONTEXT_TOOL,
  MemoryAgentRunStore,
  compactSessionForced,
  compactionPolicyFor,
  createAgentRuntime,
  estimateMessages,
  type ChatMessage,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
} from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { DemoMockLlm } from "../src/demo/mock-llm";
import { SqliteCoreStore } from "../src/store";

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
});

const bigPage = "网页正文".repeat(3_000);
const toolCall = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });

/** 一段较长的会话：旧的网页原文、已确认证据、待回答追问、用户的决定，最后两轮是新的。 */
function longSession(): ChatMessage[] {
  return [
    { role: "user", content: "帮我准备字节的投递" },
    { role: "assistant", content: "", tool_calls: [toolCall("t1", "fetch_page", { url: "https://example.invalid/jd" })] },
    { role: "tool", tool_call_id: "t1", name: "fetch_page", content: JSON.stringify({ ok: true, url: "https://example.invalid/jd", text: bigPage }) },
    { role: "assistant", content: "", tool_calls: [toolCall("t2", "get", { type: "memory", id: 7 })] },
    { role: "tool", tool_call_id: "t2", name: "get", content: JSON.stringify({ ok: true, record: { type: "memory", id: 7, confirmed: true, title: "埋点项目", body: "负责埋点方案，日活从 2 万到 5 万（用户确认原话）" } }) },
    { role: "assistant", content: "", tool_calls: [toolCall("t3", "request_user_input", { question: "实习时长是多久？" })] },
    { role: "tool", tool_call_id: "t3", name: "request_user_input", content: JSON.stringify({ ok: true, requires_input: true, input_request: { question: "实习时长是多久？" }, asks: ["实习时长是多久？"] }) },
    { role: "user", content: "我决定只投深圳的岗位，不要杭州" },
    { role: "assistant", content: "好的，记下了：只投深圳。".repeat(80) },
    { role: "user", content: "第二轮：看看我的简历" },
    { role: "assistant", content: "简历看完了，三处要改。" },
    { role: "user", content: "第三轮：先改第一处" },
    { role: "assistant", content: "已改第一处。" },
  ];
}

describe("compactSessionForced（手动 / Agent 调用的压缩）", () => {
  it("压缩旧的网页原文，保留证据、追问、用户原话和最近两轮原文", () => {
    const messages = longSession();
    const result = compactSessionForced(messages, 2_000, { policy: compactionPolicyFor(64_000), keepRecentTurns: 2, focus: "保留字节岗位的要求" });
    expect(result.compacted).toBe(true);
    expect(result.after).toBeLessThan(result.before);
    expect(result.before).toBe(2_000 + estimateMessages(messages));
    // 网页原文压掉，可以重新 fetch_page。
    expect(String(result.messages[2].content)).not.toContain(bigPage);
    expect(String(result.messages[2].content)).toContain("example.invalid/jd");
    // 事实门证据：已确认记忆原文一字不改。
    expect(result.messages[4].content).toBe(messages[4].content);
    // 待回答的追问原样保留。
    expect(result.messages[6].content).toBe(messages[6].content);
    // 用户说过的话（含决定）一条不动。
    for (const index of [0, 7, 9, 11]) expect(result.messages[index].content).toBe(messages[index].content);
    // 最近两轮原文不动。
    expect(result.messages.slice(9)).toEqual(messages.slice(9));
    // 工具调用配对不拆。
    expect(result.messages.length).toBe(messages.length);
    expect(result.ledger).toContain("已确认的证据（记忆） #7");
    expect(result.ledger).toContain("保留字节岗位的要求");
  });

  it("太短（不到要保留的轮数）就不压，原样返回", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "你好" }, { role: "assistant", content: "在" }];
    const result = compactSessionForced(messages, 100, { policy: compactionPolicyFor(64_000), keepRecentTurns: 2 });
    expect(result.compacted).toBe(false);
    expect(result.messages).toEqual(messages);
    expect(result.after).toBe(result.before);
  });
});

const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true };

/** 按顺序回放的脚本模型：每次请求取下一步；记下看到的请求。 */
function scripted(steps: Array<{ text?: string; calls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }>, seen: ChatRequest[], model = "fake-1"): LlmClient {
  let index = 0;
  return {
    provider: "fake",
    model,
    async chat() { return null; },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seen.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })));
      const step = steps[Math.min(index, steps.length - 1)];
      index += 1;
      if (step.text) yield { type: "text_delta", text: step.text };
      const toolCalls = (step.calls || []).map((call) => ({ ...call, arguments: JSON.stringify(call.args) }));
      yield { type: "done", result: { provider: "fake", model, content: step.text || "", reasoning: "", toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", usage } };
    },
  };
}

function runtime(llm: () => LlmClient) {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return createAgentRuntime({ store, runs: new SqliteAgentRunStore(store), llm, streamGuard: false });
}

const lastText = (request: ChatRequest) => {
  const last = request.messages[request.messages.length - 1];
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
};

describe("Agent 自己决定调用 compact_context", () => {
  it("工具对模型可见；每轮请求末尾带上下文用量 / 上限；调用后返回压缩前后 token 数，trace 记 trigger=agent", async () => {
    const seen: ChatRequest[] = [];
    const client = scripted([
      { text: "长回答：" + "这一段分析很长。".repeat(200) },
      { calls: [{ id: "c1", name: COMPACT_CONTEXT_TOOL, args: { keep_recent_turns: 1, focus: "保留岗位要求" } }] },
      { text: "压缩好了，继续。" },
    ], seen);
    const agent = runtime(() => client);
    const first = await agent.conversationTurn({ message: "资料：" + "负责数据分析，写周报。".repeat(400) });
    expect(first.ok).toBe(true);
    const second = await agent.conversationTurn({ message: "上下文有点长了，整理一下再继续", conversation_id: first.conversation_id });
    expect(second.ok).toBe(true);

    expect(seen[0].tools?.some((tool) => tool.name === COMPACT_CONTEXT_TOOL)).toBe(true);
    const description = seen[0].tools?.find((tool) => tool.name === COMPACT_CONTEXT_TOOL)?.description || "";
    expect(description).toMatch(/用量/);
    expect(description).toMatch(/话题/);
    expect(description).toMatch(/工具/);
    expect(lastText(seen[0])).toMatch(/上下文用量：约 [\d,]+ \/ [\d,]+ tokens/);

    const events = await agent.state.listEvents(second.run.id);
    const compactions = events.filter((event) => event.type === "runtime.compaction_completed");
    expect(compactions).toHaveLength(1);
    expect(compactions[0].payload).toMatchObject({ trigger: "agent", compacted: true, focus: "保留岗位要求", keep_recent_turns: 1 });
    const done = events.find((event) => event.type === "runtime.tool_completed" && (event.payload as Record<string, unknown>).operation === COMPACT_CONTEXT_TOOL);
    const result = JSON.parse(String(((done?.payload as any).result.content[0].text)));
    expect(result).toMatchObject({ ok: true, trigger: "agent", compacted: true });
    expect(typeof result.before_tokens).toBe("number");
    expect(typeof result.after_tokens).toBe("number");
    expect(result.after_tokens).toBeLessThan(result.before_tokens);
    // 压缩后下一次请求里，较早的长回答被截短，用户原话不动。
    const afterRequest = JSON.stringify(seen[2].messages);
    expect(afterRequest).not.toContain("这一段分析很长。".repeat(200));
    expect(afterRequest).toContain("负责数据分析，写周报。".repeat(400));
    expect(result.window_tokens).toBeGreaterThan(0);
  });

  it("每轮的 context_usage 用这个模型的真实窗口和压缩线，不是固定 256K", async () => {
    const seen: ChatRequest[] = [];
    const agent = runtime(() => scripted([{ text: "好。" }], seen, "moonshot-v1-32k"));
    const result = await agent.conversationTurn({ message: "你好" });
    const events = await agent.state.listEvents(result.run.id);
    const turn = events.find((event) => event.type === "runtime.turn_completed");
    const usageNow = (turn?.payload as any).context_usage;
    expect(usageNow).toMatchObject({ window: 32_768, compact_at: 32_768 - compactionPolicyFor(32_768).reserveTokens, estimated: true });
    // 估算包含系统提示词和工具说明，不只是消息 JSON 长度的 1/4。
    expect(usageNow.used).toBeGreaterThan(1_000);
  });

  it("失败且无真实 provider usage 的轮次不伪造 context_usage（避免新对话圆环误显 4%）", async () => {
    const failingClient: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(): AsyncIterable<LlmStreamEvent> {
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "",
            reasoning: "",
            toolCalls: [],
            finishReason: "error",
            error: "HTTP 400 invalid request",
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true },
          },
        };
      },
    };
    const agent = runtime(() => failingClient);
    const result = await agent.conversationTurn({ message: "测试失败" });
    const events = await agent.state.listEvents(result.run.id);
    const turn = events.find((event) => event.type === "runtime.turn_completed");
    expect(turn).toBeTruthy();
    expect((turn?.payload as Record<string, unknown> | undefined)?.context_usage).toBeUndefined();

    // Error turn in a conversation that already succeeded must also omit context_usage (never overwriting prior usage).
    const seen: ChatRequest[] = [];
    let callIdx = 0;
    const okThenFail: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
        seen.push(request);
        callIdx += 1;
        if (callIdx === 1) {
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-1",
              content: "ok",
              reasoning: "",
              toolCalls: [],
              finishReason: "stop",
              usage: { input_tokens: 120, output_tokens: 18, total_tokens: 138, estimated: false },
            },
          };
          return;
        }
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "",
            reasoning: "",
            toolCalls: [],
            finishReason: "error",
            error: "HTTP 400 invalid request",
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true },
          },
        };
      },
    };
    const agent2 = runtime(() => okThenFail);
    const first = await agent2.conversationTurn({ message: "成功一轮" });
    const firstTurn = (await agent2.state.listEvents(first.run.id)).find((e) => e.type === "runtime.turn_completed");
    expect((firstTurn?.payload as { context_usage?: { used?: number; estimated?: boolean } })?.context_usage).toMatchObject({
      used: 138,
      estimated: false,
    });
    const second = await agent2.conversationTurn({ message: "随后失败", conversation_id: first.conversation_id });
    const secondTurn = (await agent2.state.listEvents(second.run.id)).find((e) => e.type === "runtime.turn_completed");
    expect(secondTurn).toBeTruthy();
    expect((secondTurn?.payload as Record<string, unknown> | undefined)?.context_usage).toBeUndefined();
  });

  it("接近上限时系统兜底自动压缩，trace 记 trigger=system", async () => {
    const seen: ChatRequest[] = [];
    const agent = runtime(() => scripted([{ text: "好。" }], seen, "moonshot-v1-32k"));
    const result = await agent.conversationTurn({ message: "资料：" + "负责数据分析，写周报。".repeat(5_800) });
    const events = await agent.state.listEvents(result.run.id);
    const compactions = events.filter((event) => event.type === "runtime.compaction_completed");
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions[0].payload).toMatchObject({ trigger: "system", mode: "window_compaction" });
  });
});

describe("用户点用量环：同一套压缩，下一步之前执行", () => {
  it("空闲时请求压缩：记到这个对话的下一轮，开始前压缩一次，trace 记 trigger=user", async () => {
    const seen: ChatRequest[] = [];
    const agent = runtime(() => scripted([{ text: "长回答：" + "这一段分析很长。".repeat(200) }], seen));
    const first = await agent.conversationTurn({ message: "资料：" + "负责数据分析，写周报。".repeat(400) });
    await agent.conversationTurn({ message: "第二轮", conversation_id: first.conversation_id });
    const queued = await agent.requestCompaction(String(first.conversation_id), { focus: "保留数据分析经历" });
    expect(queued).toMatchObject({ ok: true, status: "next_turn" });
    const third = await agent.conversationTurn({ message: "第三轮", conversation_id: first.conversation_id });
    const events = await agent.state.listEvents(third.run.id);
    const compactions = events.filter((event) => event.type === "runtime.compaction_completed");
    expect(compactions).toHaveLength(1);
    expect(compactions[0].payload).toMatchObject({ trigger: "user", compacted: true, focus: "保留数据分析经历" });
    // 只压一次：再下一轮不再压。
    const fourth = await agent.conversationTurn({ message: "第四轮", conversation_id: first.conversation_id });
    const later = (await agent.state.listEvents(fourth.run.id)).filter((event) => event.type === "runtime.compaction_completed");
    expect(later).toHaveLength(0);
  });

  it("HTTP：POST /api/agent/runtime/conversations/:id/compact", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const seen: ChatRequest[] = [];
    const app = createApp({ store, runtime: "browser", storage: "indexeddb", llm: () => scripted([{ text: "好。" }], seen), agentRuns: new MemoryAgentRunStore() });
    const turn = await (await app.request("/api/agent/runtime/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "你好" }) })).json() as any;
    const res = await app.request(`/api/agent/runtime/conversations/${turn.conversation_id}/compact`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ focus: "重点" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "next_turn" });
    const missing = await app.request("/api/agent/runtime/conversations/conv_nope/compact", { method: "POST" });
    expect(missing.status).toBe(404);
  });
});

describe("OFFERU_DEMO_LLM=mock：演示模型会主动调用一次 compact_context", () => {
  it("用户说「压缩上下文」→ 先调工具，拿到结果后用文字收尾；普通消息直接回一句 mock 文字", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const mock = new DemoMockLlm();
    const agent = createAgentRuntime({ store, runs: new SqliteAgentRunStore(store), llm: () => mock, streamGuard: false });
    const first = await agent.conversationTurn({ message: "你好" });
    expect(first.ok).toBe(true);
    expect(first.assistant_message).toContain("mock");
    const second = await agent.conversationTurn({ message: "对话有点长，帮我压缩上下文", conversation_id: first.conversation_id });
    expect(second.ok).toBe(true);
    const events = await agent.state.listEvents(second.run.id);
    expect(events.some((event) => event.type === "runtime.tool_started" && (event.payload as Record<string, unknown>).operation === COMPACT_CONTEXT_TOOL)).toBe(true);
    expect(events.filter((event) => event.type === "runtime.compaction_completed")[0]?.payload).toMatchObject({ trigger: "agent" });
    expect(second.assistant_message).toMatch(/压缩/);
  });
});
