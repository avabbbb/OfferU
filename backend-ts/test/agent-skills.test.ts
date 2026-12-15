// Progressive Skill loading (packages/core/src/agent/skills.ts): the system prompt carries the core
// rules + a skill index; a skill whose triggers match the message or the recent conversation is
// loaded up front, the rest are read with skill_read. Driven through the real HTTP run endpoint.

import { afterEach, describe, expect, it } from "vitest";

import { AGENT_SKILLS, CORE_RULES, matchSkills, type ChatRequest, type LlmClient, type LlmStreamEvent, type ParsedToolCall } from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

type Turn = { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> };

function scriptedLlm(turns: Turn[], seen: ChatRequest[]): LlmClient {
  return {
    provider: "fake",
    model: "fake-1",
    async chat() { return null; },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seen.push(request);
      const turn = turns.shift() ?? { text: "好。" };
      const toolCalls: ParsedToolCall[] = (turn.calls || []).map((call, index) => ({ id: `call_${index}`, name: call.name, arguments: JSON.stringify(call.args), args: call.args }));
      if (turn.text) yield { type: "text_delta", text: turn.text };
      yield { type: "done", result: { provider: "fake", model: "fake-1", content: turn.text || "", reasoning: "", toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, estimated: false } } };
    },
  };
}

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
});

function setup(turns: Turn[]) {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  const seen: ChatRequest[] = [];
  const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store), llm: () => scriptedLlm(turns, seen) });
  const send = async (message: string, conversationId?: string) => {
    const response = await app.request("/api/agent/runtime/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, conversation_id: conversationId }) });
    expect(response.status).toBe(200);
    return await response.json() as { conversation_id: string };
  };
  return { send, seen };
}

const MOCK_RULE = "这条回复只用一个问题追问他具体做了什么或结果";
const system = (request: ChatRequest) => String(request.messages[0].content);

describe("progressive skills", () => {
  it("a plain request gets the core rules and the index, not the skill bodies", async () => {
    const { send, seen } = setup([{ text: "你好。" }]);
    await send("今天要做什么");
    expect(system(seen[0])).toContain(CORE_RULES.trim());
    expect(system(seen[0])).toContain("技能索引");
    for (const skill of AGENT_SKILLS) expect(system(seen[0])).toContain(`- ${skill.id}（`);
    expect(system(seen[0])).not.toContain(MOCK_RULE);
    expect(system(seen[0])).not.toContain("## 面试方案 里加「Gap 质疑题」");
    expect(seen[0].tools?.map((tool) => tool.name)).toContain("skill_read");
  });

  it("mock interview rules load up front, and stay loaded on a vague follow-up answer in the same conversation", async () => {
    const { send, seen } = setup([{ text: "第 1 题：讲讲你做过的数据分析项目。" }, { text: "你具体用 SQL 做了什么？" }]);
    const first = await send("帮我模拟面试这个岗位");
    expect(system(seen[0])).toContain(MOCK_RULE);
    expect(system(seen[0])).toContain("interview-practice（模拟面试与面试准备）：模拟面试、押题、自我介绍、面试复盘 · 已加载");
    await send("就是用 SQL 查了一些数据", first.conversation_id);
    expect(system(seen[1])).toContain(MOCK_RULE);
  });

  it("tailoring asks only when the target role or approach is unclear, and always keeps the original resume", () => {
    const tailoring = AGENT_SKILLS.find((skill) => skill.id === "resume-tailoring")!.body;
    for (const text of [CORE_RULES, tailoring]) {
      expect(text).not.toMatch(/必须先询问用户确认目标岗位|先问清楚要不要按目标岗位/);
      expect(text).toMatch(/原版主简历/);
    }
    expect(CORE_RULES).toContain("目标岗位或改法不明确时才先问一句");
  });

  it("skill_read returns the full method; an unknown id says which exist", async () => {
    const { send, seen } = setup([
      { calls: [{ name: "skill_read", args: { id: "role-research" } }, { name: "skill_read", args: { id: "salary" } }] },
      { text: "好。" },
    ]);
    await send("今天要做什么");
    const replies = seen[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(String(message.content)));
    expect(replies[0]).toMatchObject({ ok: true, id: "role-research" });
    expect(replies[0].body).toContain("## 面试方案 里加「Gap 质疑题」");
    expect(replies[1]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(replies[1].error.suggestedAction).toContain("interview-practice");
  });
});

// 求职经验落到技能（2026-12-14）：用户真实说法要能加载到对应技能，近似词不误触发。
describe("career skill triggers", () => {
  const ids = (text: string) => matchSkills([text]).map((skill) => skill.id);
  it.each([
    ["我想找新工作，最近有什么机会", "job-evaluation"],
    ["这两个offer怎么选", "job-evaluation"],
    ["今天投什么", "job-evaluation"],
    ["年限不够还值得投吗", "job-evaluation"],
    ["我拿到口头offer了，可以先离职吗", "job-evaluation"],
    ["下周有个HR面，离职原因怎么说", "role-research"],
    ["这个岗位是新增还是替补", "role-research"],
    ["我同时有三家公司在约面试，时间都还没定，应该先面哪家？", "interview-practice"],
    ["我不知道简历写什么，感觉自己没什么经历", "experience-mining"],
    ["帮我梳理一下我的经历", "experience-mining"],
    ["我的实习写得像流水账", "experience-mining"],
    ["我是应届生，没有实习经历", "experience-mining"],
    ["我不知道自己适合什么岗位", "experience-mining"],
    ["我不知道自己适合什么岗位", "job-evaluation"],
    ["面试官会不会按简历深挖，我怕讲不清", "interview-practice"],
    ["简历上这句其实是同事做的，面试会被问到吗", "interview-practice"],
    ["投了二十家都没回音，怎么办", "resume-tailoring"],
    ["我想先整理一份简历母稿，很多事记不清了", "experience-mining"],
    ["帮我看看投递结果，哪版效果好", "resume-tailoring"],
  ])("「%s」加载 %s", (text, id) => {
    expect(ids(text)).toContain(id);
  });
  it.each([
    ["我在找工作室的地址", "job-evaluation"],
    ["帮我改一下简历", "job-evaluation"],
    ["帮我写封邮件回复HR", "role-research"],
    ["帮我改一下简历", "experience-mining"],
    ["针对这个岗位帮我改一版简历", "experience-mining"],
    ["这个岗位值不值得投", "experience-mining"],
    ["给我来一场模拟面试", "experience-mining"],
  ])("「%s」不加载 %s", (text, id) => {
    expect(ids(text)).not.toContain(id);
  });
  it("新增的几条做法写进了对应技能", () => {
    const body = (id: string) => AGENT_SKILLS.find((skill) => skill.id === id)?.body ?? "";
    expect(body("role-research")).toMatch(/离职原因/);
    expect(body("role-research")).toMatch(/新增还是替补/);
    expect(body("job-evaluation")).toMatch(/书面/);
    expect(body("job-evaluation")).toMatch(/写明必须/);
    expect(body("interview-practice")).toMatch(/热身/);
  });
  it("改简历 SOP 的做法写进了对应技能", () => {
    const body = (id: string) => AGENT_SKILLS.find((skill) => skill.id === id)?.body ?? "";
    expect(body("experience-mining")).toMatch(/一次只问一个问题/);
    expect(body("experience-mining")).toMatch(/推断/);
    expect(body("experience-mining")).toMatch(/不编、不估数字/);
    expect(body("resume-tailoring")).toMatch(/满意的原样保留/);
    expect(body("resume-tailoring")).toMatch(/比别人强在哪/);
    expect(body("interview-practice")).toMatch(/学习任务/);
    expect(body("interview-practice")).toMatch(/不自己删/);
    expect(body("job-evaluation")).toMatch(/1–3 个初步方向/);
    expect(body("experience-mining")).toMatch(/【待补】/);
    expect(body("experience-mining")).toMatch(/保密信息/);
    expect(body("resume-tailoring")).toMatch(/逐段改，不一次生成整份/);
    expect(body("resume-tailoring")).toMatch(/applied_resume_id/);
    expect(body("resume-tailoring")).toMatch(/少于 5 个只描述不下结论/);
    expect(body("interview-practice")).toMatch(/resume_questions/);
  });
});
