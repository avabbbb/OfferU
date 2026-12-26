// /api/interviews, /api/interview, /api/consent, /api/connections — ported from
// ts/interview-config (Python routes/interviews.py, interview.py, consent.py, connections.py).

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { CONSENT_VERSION, DEFAULT_SCORING_SKILL, saveRecord, type ConfigStore, type StoredConfig } from "@offeru/core";

import { createApp } from "../src/app";
import { nodeConsentFile } from "../src/routes/companion/consent-file";
import { ConfigRuntime } from "../src/routes/config";
import { SqliteCoreStore } from "../src/store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

type Call = { url: string; init?: RequestInit };

/** Fake provider: /chat/completions answers from `replies` in order, /models lists two. */
function fakeProvider(replies: string[] = []) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "m-b", owned_by: "x" }, { id: "m-a", display_name: "A" }] }), { status: 200 });
    }
    if (url.endsWith("/audio/transcriptions")) return new Response(JSON.stringify({ text: " 你好 面试官 " }), { status: 200 });
    const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number; max_completion_tokens?: number };
    const content = body.max_tokens === 5 ? "hi" : replies.shift() ?? "";
    return new Response(JSON.stringify({ model: "deepseek-v4-flash", choices: [{ message: { content } }] }), { status: 200 });
  };
  return { calls, fetch: fetchImpl };
}

function memoryConfig(): ConfigStore {
  let saved: StoredConfig | null = null;
  return {
    async load() { return saved; },
    async save(config) { saved = JSON.parse(JSON.stringify(config)); },
  };
}

function setup(replies: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "offeru-iv-"));
  const store = new SqliteCoreStore(":memory:");
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const provider = fakeProvider(replies);
  const config = new ConfigRuntime(memoryConfig(), provider.fetch);
  const app = createApp({
    store, runtime: "node", storage: "sqlite", config, llm: () => config.llm(), llmFetch: provider.fetch,
    consent: nodeConsentFile(join(dir, "platform-consent.json")),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { dir, store, provider, app, call };
}

const DEEPSEEK = {
  llm_api_configs: [{ provider_id: "deepseek", service_name: "DeepSeek", base_url: "https://api.deepseek.com", api_key: "sk-real-secret-123456", model: "deepseek-v4-flash", is_active: true }],
};

describe("/api/consent and /api/connections", () => {
  it("platform-collect: status, stale version 409, agree, revoke", async () => {
    const { call, dir } = setup();
    expect((await call("GET", "/api/consent/platform-collect")).body).toMatchObject({ version: CONSENT_VERSION, agreed: false, agreed_version: null, agreed_at: null });
    expect((await call("POST", "/api/consent/platform-collect", { version: "2020-01-01" })).status).toBe(409);
    const agreed = await call("POST", "/api/consent/platform-collect", { version: CONSENT_VERSION });
    expect(agreed.body).toMatchObject({ agreed: true, agreed_version: CONSENT_VERSION });
    expect(agreed.body.agreed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(JSON.parse(readFileSync(join(dir, "platform-consent.json"), "utf8")).version).toBe(CONSENT_VERSION);
    expect((await call("DELETE", "/api/consent/platform-collect")).body.agreed).toBe(false);
  });

  it("connections lists manual/web plus all registry sources", async () => {
    const { call } = setup();
    const body = (await call("GET", "/api/connections/")).body as { connections: Array<{ source_id: string; status: string; experimental: boolean }> };
    expect(body.connections.slice(0, 2).map((item) => item.source_id)).toEqual(["manual", "web"]);
    expect(body.connections).toHaveLength(16);
    expect(body.connections.find((item) => item.source_id === "beisen")).toMatchObject({ status: "READY", experimental: false });
    expect(body.connections.find((item) => item.source_id === "boss")).toMatchObject({ status: "AUTH_REQUIRED", experimental: true });
  });
});

const QUESTIONS = JSON.stringify({ questions: [{ question: "讲一个你推动项目的例子", type: "behavioral", focus: "推动力", tips: "STAR" }] });
const EVALUATION = JSON.stringify({
  dimensions: Object.fromEntries(DEFAULT_SCORING_SKILL.dimensions.map((dimension) => [dimension.key, {
    score: 30, evidence: [], missing_evidence: true, not_applicable: false, strength: "", improvement: "补充可核对的结果",
  }])),
  strengths: [],
  improvements: ["补充数据"],
  suggestion: "说清楚你做了什么、结果如何",
});

describe("/api/interviews (routes/interviews.py) with the configured model", () => {
  it("runtime → create → answer → get → list → restart → delete", async () => {
    const { call } = setup([QUESTIONS, EVALUATION]);
    expect((await call("GET", "/api/interviews/runtime")).status).toBe(501);
    await call("PUT", "/api/config/", DEEPSEEK);
    const runtime = await call("GET", "/api/interviews/runtime");
    expect(runtime.body.runtime).toMatchObject({ provider: "deepseek", model: "deepseek-v4-flash", is_local: false, consent_policy: "explicit_cloud_consent" });

    const refused = await call("POST", "/api/interviews/", { model_provider: "deepseek", data_consent: false, consented_data_categories: ["interview_configuration", "interview_transcript"], question_count: 1 });
    expect(refused).toMatchObject({ status: 400, body: { detail: "云端模型必须取得本次面试数据发送同意" } });
    const created = await call("POST", "/api/interviews/", {
      title: "模拟一面", model_provider: "deepseek", data_consent: true, consented_data_categories: ["interview_configuration", "interview_transcript"], question_count: 1,
    });
    expect(created.status).toBe(200);
    const id = created.body.id;
    expect(created.body).toMatchObject({ title: "模拟一面", status: "active" });

    const answered = await call("POST", `/api/interviews/${id}/messages`, { question_index: 0, content: "我在实习里推动了一个上线项目", model_provider: "deepseek" });
    expect(answered.status).toBe(200);

    const detail = await call("GET", `/api/interviews/${id}?detail=summary`);
    expect(detail.status).toBe(200);
    expect(Array.isArray((await call("GET", "/api/interviews/?limit=5")).body)).toBe(true);
    expect((await call("GET", "/api/interviews/?limit=0")).status).toBe(400);
    expect((await call("GET", "/api/interviews/scoring-skills")).body.items[0].skill_id).toBe("evidence-interview-score");
    expect((await call("POST", "/api/interviews/debriefs", { calendar_event_id: 1, answers: ["x"] })).status).toBe(501);
    expect((await call("DELETE", `/api/interviews/${id}`, { reason: "练完了" })).body).toEqual({ success: true, interview_id: id, memory_invalidation: null });
    expect((await call("GET", `/api/interviews/${id}`)).status).toBe(404);
  });

  it("forgiving contract: defaults omitted provider/categories/index; 501 notices name replacement routes", async () => {
    const { call } = setup([EVALUATION, EVALUATION]);
    await call("PUT", "/api/config/", DEEPSEEK);
    const wrongProvider = await call("POST", "/api/interviews/", { model_provider: "openai", data_consent: true, questions: ["Q1"] });
    expect(wrongProvider.status).toBe(400);
    const refused = await call("POST", "/api/interviews/", { data_consent: false, questions: ["Q1"] });
    expect(refused).toMatchObject({ status: 400, body: { detail: "云端模型必须取得本次面试数据发送同意" } });
    const created = await call("POST", "/api/interviews/", { title: "宽容面试", questions: ["题目一", "题目二"], data_consent: true });
    expect(created.status).toBe(200);
    expect(created.body.data_consent.categories).toEqual(expect.arrayContaining(["interview_configuration", "interview_transcript"]));
    const id = created.body.id;
    const first = await call("POST", `/api/interviews/${id}/messages`, { content: "我在项目里做过离线评测" });
    expect(first.status).toBe(200);
    expect(first.body.adaptive_follow_up).toMatchObject({ triggered: true, required: true });
    expect(first.body.adaptive_follow_up.question.endsWith("？")).toBe(true);
    expect(first.body.adaptive_follow_up.question.split(/[。！？?]/).filter(Boolean)).toHaveLength(1);
    expect(Array.isArray(first.body.adaptive_follow_up.evidence_refs)).toBe(true);
    const retried = await call("POST", `/api/interviews/${id}/messages`, { question_index: 0, content: "我在项目里做过离线评测", model_provider: "deepseek" });
    expect(retried.status).toBe(200);
    expect(retried.body.duplicate).toBe(true);
    expect(retried.body.adaptive_follow_up).toEqual(first.body.adaptive_follow_up);

    const debrief = await call("POST", "/api/interviews/debriefs", { calendar_event_id: 1, answers: ["x"] });
    expect(debrief.status).toBe(501);
    expect(debrief.body.detail).toContain("POST /api/agent/interviews/:id/debrief-evolve");
    const focus = await call("GET", "/api/interviews/focus-plan");
    expect(focus.status).toBe(501);
    expect(focus.body.detail).toContain("POST /api/agent/role-intelligence/run");
    expect(focus.body.detail).toContain("POST /api/agent/jobs/:id/interview-prep");

    // The replacement routes named in the 501 notices must actually exist (not generic 404 Not Found).
    const runAlias = await call("POST", "/api/agent/role-intelligence/run", { job_id: 999999 });
    expect(runAlias.status).toBe(404);
    expect(String(runAlias.body.detail)).toContain("岗位");
    const prepGet = await call("GET", "/api/agent/jobs/999999/interview-prep");
    expect(prepGet.status).toBe(404);
    expect(String(prepGet.body.detail)).toContain("岗位");
    const prepPost = await call("POST", "/api/agent/jobs/999999/interview-prep");
    expect(prepPost.status).toBe(404);
    expect(String(prepPost.body.detail)).toContain("岗位");
  });

  it("low content score (17.8) on a long perfunctory answer still triggers unified adaptive_follow_up", async () => {
    const low = JSON.stringify({
      dimensions: Object.fromEntries(DEFAULT_SCORING_SKILL.dimensions.map((dimension) => [dimension.key, {
        score: 17.8, evidence: ["我做了测试"], missing_evidence: false, not_applicable: false, strength: "", improvement: "补充细节",
      }])),
      strengths: [],
      improvements: ["补充证据"],
      suggestion: "补充可核查的动作和结果",
    });
    const { call } = setup([low]);
    await call("PUT", "/api/config/", DEEPSEEK);
    const created = await call("POST", "/api/interviews/", { title: "低分追问", questions: ["题目一"], data_consent: true });
    const id = created.body.id;
    const longAnswer = "我做了测试并且看了一下结果感觉还可以，后面也做了一些调整，整体来说还行吧，没有什么特别的地方。";
    const answered = await call("POST", `/api/interviews/${id}/messages`, { content: longAnswer });
    expect(answered.status).toBe(200);
    expect(answered.body.evaluation.content_score).toBeLessThan(60);
    expect(answered.body.adaptive_follow_up).toMatchObject({ triggered: true, required: true });
    expect(answered.body.adaptive_follow_up.reason).toContain("低于 60");
    expect(answered.body.adaptive_follow_up.question.split(/[。！？?]/).filter(Boolean)).toHaveLength(1);
  });

  it("reviews CRUD and audio transcription through the provider", async () => {
    const { call, app, provider } = setup();
    const created = await call("POST", "/api/interviews/reviews", { company: "飞书", role: "产品", round_label: "一面", questions: [{ question: "自我介绍", answer: "", reflection: "", reaction: "" }] });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ company: "飞书", role: "产品", round_label: "一面", outcome: "pending" });
    const id = created.body.id;
    const updated = await call("PUT", `/api/interviews/reviews/${id}`, { company: "飞书", role: "产品", outcome: "passed" });
    expect(updated.body.outcome).toBe("passed");
    expect((await call("GET", "/api/interviews/reviews")).body.items).toHaveLength(1);

    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(16)], { type: "audio/webm" }), "a.webm");
    expect((await app.request("/api/interviews/reviews/transcribe", { method: "POST", body: form })).status).toBe(501);
    await call("PUT", "/api/config/", DEEPSEEK);
    const bad = new FormData();
    bad.append("file", new Blob([new Uint8Array(4)]), "a.exe");
    expect((await app.request("/api/interviews/reviews/transcribe", { method: "POST", body: bad })).status).toBe(400);
    const again = new FormData();
    again.append("file", new Blob([new Uint8Array(16)], { type: "audio/webm" }), "a.webm");
    const transcribed = await app.request("/api/interviews/reviews/transcribe", { method: "POST", body: again });
    expect(await transcribed.json()).toEqual({ transcript: "你好 面试官" });
    expect(provider.calls.at(-1)!.url).toBe("https://api.deepseek.com/audio/transcriptions");

    expect((await call("DELETE", `/api/interviews/reviews/${id}`)).body).toEqual({ deleted: id });
  });

  it("question bank: collect, list experiences, extract via model, list questions", async () => {
    const { call } = setup([JSON.stringify({ rounds: [], questions: [{ question_text: "介绍一个项目", round_type: "department", category: "project", difficulty: 3 }] })]);
    const collected = await call("POST", "/api/interview/collect", { company: "字节", role: "后端", raw_text: "一面问了项目和算法题，二面聊系统设计" });
    expect(collected.status).toBe(200);
    expect((await call("GET", "/api/interview/experiences")).body[0]).toMatchObject({ company: "字节", role: "后端", questions_count: 0, source_platform: "manual" });
    await call("PUT", "/api/config/", DEEPSEEK);
    const extracted = await call("POST", "/api/interview/extract", { experience_id: collected.body.id });
    expect(extracted.body).toMatchObject({ experience_id: collected.body.id, questions_count: 1 });
    expect((await call("GET", "/api/interview/questions?company=字节")).body[0]).toMatchObject({ question_text: "介绍一个项目", category: "project", frequency: 1 });
    expect((await call("POST", "/api/interview/extract", { experience_id: 999 })).status).toBe(404);
  });

  // 权限原则 2026-12-04：Agent 推断、用户没确认的经历不能进面试回答的证据。
  it("generate-answer only feeds confirmed memories to the model", async () => {
    const { call, store, provider } = setup([
      JSON.stringify({ rounds: [], questions: [{ question_text: "介绍一个项目", round_type: "department", category: "project", difficulty: 3 }] }),
      "参考回答",
    ]);
    const collected = await call("POST", "/api/interview/collect", { company: "字节", role: "后端", raw_text: "一面问了项目和算法题，二面聊系统设计" });
    await call("PUT", "/api/config/", DEEPSEEK);
    await call("POST", "/api/interview/extract", { experience_id: collected.body.id });
    await saveRecord(store, { type: "profile", data: { name: "张测试" } }, { actor: "你", now: "2026-12-04T12:00:00", today: "2026-12-04" });
    await saveRecord(store, { type: "memory", data: { kind: "experience", title: "OfferU", body: "独立开发求职 Agent" } }, { actor: "你", now: "2026-12-04T12:00:00", today: "2026-12-04" });
    await saveRecord(store, { type: "memory", data: { kind: "experience", title: "推断", body: "主导千万级 GMV 增长项目" } }, { actor: "hark-eval", now: "2026-12-04T12:00:00", today: "2026-12-04" });
    const listed = (await call("GET", "/api/interview/questions?company=字节")).body;
    const questionId = listed[0].question_id ?? listed[0].id;
    const answered = await call("POST", "/api/interview/generate-answer", { question_id: questionId });
    expect(answered.status).toBe(200);
    const prompt = provider.calls.map((c) => String(c.init?.body ?? "")).join("\n");
    expect(prompt).toContain("独立开发求职 Agent");
    expect(prompt).not.toContain("千万级 GMV");
  });
});

describe("/api/consent without a consent store", () => {
  it("answers 501 (stateless Worker)", async () => {
    const store = new SqliteCoreStore(":memory:");
    cleanups.push(() => store.close());
    const app = createApp({ store, runtime: "worker", storage: "none" });
    expect((await app.request("/api/consent/platform-collect")).status).toBe(501);
  });
});
