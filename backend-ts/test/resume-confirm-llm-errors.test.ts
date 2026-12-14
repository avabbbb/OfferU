// 修复轨道 C 的回归：简历 AI 改写先确认后写入（W1-5）、结构化错误分类（W3-1）、不可重试错误不重试 + 熔断（W3-2）。
import {
  applyGroundedResumeDiff,
  buildGroundedResumeDiff,
  classifyLlmError,
  commitTailor,
  CoreError,
  createOpenAiLlm,
  defaultAutonomyPolicy,
  llmClientToReasoningEngine,
  MemoryBackgroundTaskStore,
  runTailor,
  saveRecord,
  USER_ACTOR,
  type FetchLike,
  type StoredConfig,
  type TailorEvent,
} from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { CompanionAutonomyScheduler } from "../src/routes/companion/scheduler";
import { ConfigRuntime } from "../src/routes/config";
import { SqliteCoreStore } from "../src/store";

const ctx = () => ({ actor: USER_ACTOR, now: "2026-12-14T09:00:00", today: "2026-12-14" });
let stores: SqliteCoreStore[] = [];
afterEach(() => { for (const s of stores) s.close(); stores = []; });
const open = () => { const s = new SqliteCoreStore(":memory:"); stores.push(s); return s; };

async function tailorSetup() {
  const store = open();
  await saveRecord(store, { type: "memory", data: { kind: "experience", title: "某银行 | 测试实习生", body: "- 编写测试用例" } }, ctx());
  const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "后端开发", jd: "负责高并发服务开发，熟悉 Java" } }, ctx())).record;
  const doc = (await saveRecord(store, { type: "doc", data: { kind: "resume", job_id: job.id, title: "美团版", body: "# 张三\n\n## 实习经历\n\n### 某银行 | 测试实习生\n\n- 编写测试用例\n" } }, ctx())).record;
  return { store, job, doc };
}
const reviewer = { chat: async () => JSON.stringify({ edits: [], notes: {}, asks: [] }) };
const drain = async (it: AsyncIterable<TailorEvent>) => { const out: TailorEvent[] = []; for await (const e of it) out.push(e); return out; };

describe("W1-5 按岗位全文改写：事实守卫命中不落盘，先预览后确认", () => {
  const fake = "# 张三\n\n## 实习经历\n\n### 某银行 | 测试实习生\n\n- 主导高并发压测，QPS 提升 300%，服务 5000 万用户\n";
  const honest = "# 张三\n\n## 实习经历\n\n### 某银行 | 测试实习生\n\n- 编写测试用例，覆盖核心接口\n";

  // 2026-12-14 起事实门对所有定制都执行（tailor-polish.test.ts）：无出处的数字和拔高在落库前就删掉，
  // 编出来的那句一个字都不进库；守卫兜底（block → 不写库）留给确认写入（commitTailor，见下一条）。
  it("编造的数字和拔高：落库前删掉，编出来的句子不进库", async () => {
    const { store, job, doc } = await tailorSetup();
    const events = await drain(runTailor({ store, llm: reviewer, stream: async function* () { yield fake; } }, doc.id, job.id));
    const last = events.at(-1) as Extract<TailorEvent, { type: "done" }>;
    expect(last.type).toBe("done");
    const saved = String((await store.get("doc", doc.id))?.body);
    for (const fakeBit of ["300%", "5000", "主导", "压测"]) expect(saved).not.toContain(fakeBit);
    expect(last.checks.block).toEqual([]);
    expect(JSON.stringify(last.checks.fact_gate)).toContain("300%");
  });

  it("preview 不写库；确认时再核事实、比对预览时的原文，过了才写", async () => {
    const { store, job, doc } = await tailorSetup();
    const events = await drain(runTailor({ store, llm: reviewer, stream: async function* () { yield honest; } }, doc.id, job.id, { preview: true }));
    const preview = events.at(-1) as Extract<TailorEvent, { type: "preview" }>;
    expect(preview).toMatchObject({ type: "preview", blocked: false, target_doc_id: doc.id, base_body: doc.body });
    expect((await store.get("doc", doc.id))?.body).toBe(doc.body);

    await expect(commitTailor(store, { doc_id: doc.id, job_id: job.id, body: fake, base_body: preview.base_body }, ctx())).rejects.toThrow("事实守卫");
    await saveRecord(store, { type: "doc", id: doc.id, data: { body: doc.body + "- 我刚手改的一句\n" } }, ctx());
    await expect(commitTailor(store, { doc_id: doc.id, job_id: job.id, body: preview.body, base_body: preview.base_body }, ctx())).rejects.toMatchObject({ code: "conflict" });
    expect((await store.get("doc", doc.id))?.body).toContain("我刚手改的一句");

    const fresh = (await store.get("doc", doc.id))!;
    const out = await commitTailor(store, { doc_id: doc.id, job_id: job.id, body: preview.body, base_body: String(fresh.body) }, ctx());
    expect(out.change_id).toBeGreaterThan(0);
    expect((await store.get("doc", doc.id))?.body).toBe(honest);
  });

  it("401：Role Intelligence 拿到 Key 无效就停，不再起草；10 分钟内不整套重跑", async () => {
    const { store, job, doc } = await tailorSetup();
    let llmCalls = 0;
    let searches = 0;
    const deny = () => { llmCalls += 1; throw new CoreError("模型 API Key 无效（HTTP 401）", "forbidden"); };
    const llm = { chat: async () => deny(), async *chatStream() { deny(); } };
    const search = { available: true, search: async () => { searches += 1; return []; } };
    const first = await drain(runTailor({ store, llm, search, ensureRoleIntelligence: true } as never, doc.id, job.id));
    expect(first.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("401") });
    expect(llmCalls).toBe(1);

    // 限流这类非致命失败：照常起草，但同一岗位 10 分钟内不再整套跑 RI
    let calls = 0;
    const flaky = { chat: async () => { calls += 1; if (calls === 1) throw new CoreError("LLM 请求失败（HTTP 429）", "invalid"); return reviewer.chat(); } };
    await drain(runTailor({ store, llm: flaky, search, ensureRoleIntelligence: true, stream: async function* () { yield honest; } } as never, doc.id, job.id));
    const before = searches;
    await drain(runTailor({ store, llm: reviewer, search, ensureRoleIntelligence: true, stream: async function* () { yield honest; } } as never, doc.id, job.id));
    expect(searches).toBe(before);
  });
});

describe("W1-5 逐句对照改写：不跨经历挪事实、提示不进要点、按原句应用、不覆盖定制版", () => {
  async function diffSetup() {
    const store = open();
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "校园二手书小程序", body: "- 用户量 3000 人，留存提升 25%" } }, ctx());
    const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "后端开发", jd: "负责高并发服务开发，熟悉 Java、Redis、MySQL" } }, ctx())).record;
    const resume = { version: 1, basics: { name: "张三", target: "", contacts: [] }, sections: [{ id: "s1", type: "internship", title: "实习经历", items: [
      { id: "i1", title: "某银行", subtitle: "测试实习生", bullets: ["负责日常功能开发", "编写测试用例"] }] }] };
    const master = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", resume } }, ctx())).record;
    return { store, job, master };
  }

  it("别的经历的数字不搬过来，「建议补充」不写进要点", async () => {
    const { store, job, master } = await diffSetup();
    const diff = await buildGroundedResumeDiff(store, { docId: master.id, jobId: job.id });
    for (const h of diff.hunks) {
      expect(h.after_text).not.toMatch(/3000|25%|建议在档案补充|高并发服务端与缓存架构/);
      expect(h.citations.every((c) => c.title !== "校园二手书小程序")).toBe(true);
    }
    expect(diff.factuality_summary.factuality_score === null || diff.factuality_summary.factuality_score <= 100).toBe(true);
  });

  it("按原句定位：预览后插了一条，也只改原来那句", async () => {
    const { store, job, master } = await diffSetup();
    await saveRecord(store, { type: "doc", id: master.id, data: { resume: { ...(master.resume as object), sections: [{ ...(master.resume as any).sections[0], items: [
      { ...(master.resume as any).sections[0].items[0], bullets: ["新插的一句", "负责日常功能开发", "编写测试用例"] }] }] } } }, ctx());
    const out = await applyGroundedResumeDiff(store, { docId: master.id, jobId: null, edits: [
      { section_id: "s1", item_id: "i1", bullet_index: 0, before_text: "负责日常功能开发", after_text: "负责落地支付对账功能" }] }, ctx());
    expect((out.resume.sections![0].items![0].bullets)).toEqual(["新插的一句", "负责落地支付对账功能", "编写测试用例"]);
  });

  it("岗位已有定制版：改写落在定制版自己的内容上，手写的句子保留；找不到原句就 409 不覆盖", async () => {
    const { store, job, master } = await diffSetup();
    const tailoredResume = { version: 1, basics: { name: "张三", target: "", contacts: [] }, sections: [{ id: "s1", type: "internship", title: "实习经历", items: [
      { id: "i1", title: "某银行", subtitle: "测试实习生", bullets: ["我为美团专门手写的一句", "编写测试用例"] }] }] };
    const tailored = (await saveRecord(store, { type: "doc", data: { kind: "resume", job_id: job.id, title: "美团版", resume: tailoredResume } }, ctx())).record;
    const edit = (before: string) => ({ section_id: "s1", item_id: "i1", bullet_index: 1, before_text: before, after_text: "编写并维护 200 条接口测试用例" });
    const out = await applyGroundedResumeDiff(store, { docId: master.id, jobId: job.id, edits: [edit("编写测试用例")] }, ctx());
    expect(out.doc_id).toBe(tailored.id);
    expect((await store.get("doc", tailored.id))?.resume).toMatchObject({ sections: [{ items: [{ bullets: ["我为美团专门手写的一句", "编写并维护 200 条接口测试用例"] }] }] });
    await expect(applyGroundedResumeDiff(store, { docId: master.id, jobId: job.id, edits: [edit("负责日常功能开发")] }, ctx())).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("W3-1 结构化错误分类", () => {
  it.each([
    [{ status: 429, message: "x" }, "rate_limit"],
    [new CoreError("模型 90 秒没有返回任何内容"), "timeout"],
    [new CoreError("LLM 请求失败（HTTP 503，openai / gpt）：overloaded"), "upstream"],
    [new CoreError("模型 API Key 无效或没有权限（m，HTTP 401）", "forbidden"), "auth"],
    [new CoreError("LLM provider「千问」已被禁用，请在设置中启用后再使用", "forbidden"), "config"],
    [new CoreError("当前模型可能不支持图片输入"), "unsupported"],
  ])("%o → %s", (cause, kind) => {
    expect(classifyLlmError(Object.assign(new Error(String((cause as Error).message)), cause)).kind).toBe(kind);
  });

  it("Agent 拿到具体的配置错误（被禁用 / 缺模型名），不再一律说「没配模型」", async () => {
    for (const [saved, expected] of [
      [{ llm_api_configs: [{ id: "c1", provider_id: "deepseek", service_name: "DS", base_url: "https://api.deepseek.com", api_key: "sk-123456789", model: "deepseek-chat" }], active_llm_config_id: "c1", disabled_llm_providers: ["deepseek"] }, "已被禁用"],
      [{ llm_api_configs: [{ id: "c1", provider_id: "custom", service_name: "GW", base_url: "https://x.example/v1", api_key: "sk-123456789", model: "" }], active_llm_config_id: "c1" }, "缺少模型名称"],
    ] as const) {
      const config = new ConfigRuntime({ load: async () => saved as unknown as StoredConfig, save: async () => undefined }, async () => new Response("{}"));
      const app = createApp({ store: open(), runtime: "browser", storage: "indexeddb", config, llm: () => config.llm() });
      const res = await app.request("/api/agent/runtime/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
      const body = await res.json() as { ok: boolean; errors: string[]; error_kind: string };
      expect(body.ok).toBe(false);
      expect(body.errors[0]).toContain(expected);
      expect(body.error_kind).toBe("config");
    }
  });
});

describe("W3-2 后台模型失败：不记「已完成」、计入日上限、连续失败熔断", () => {
  const llmAnswering = (status: number): FetchLike => async () => ({ ok: false, status, text: async () => JSON.stringify({ error: { message: "nope" } }) });

  async function runBriefings(status: number, n: number) {
    const taskStore = new MemoryBackgroundTaskStore();
    const engine = llmClientToReasoningEngine(createOpenAiLlm({ baseUrl: "https://x/v1", model: "m", sleep: async () => {}, fetch: llmAnswering(status) }));
    const scheduler = new CompanionAutonomyScheduler({ store: open(), taskStore, getPolicy: async () => defaultAutonomyPolicy(), resolveEngine: () => engine, autoStart: false });
    const statuses: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const { task } = await scheduler.ledger.enqueue({ kind: "daily_briefing", title: "简报", trigger: "manual", dedup_key: `brief:${status}:${i}` });
      statuses.push((await scheduler.runTaskById(task.id, { manualTrigger: true })).status);
    }
    return { statuses, runs: (await taskStore.getDailyUsage(new Date().toISOString().slice(0, 10))).runs, taskStore };
  }

  it("503 连续失败：记失败不记完成，第 3 次熔断暂停，次数计入日上限", async () => {
    const { statuses, runs } = await runBriefings(503, 3);
    expect(statuses).toEqual(["failed", "failed", "paused"]);
    expect(runs).toBe(3);
  });

  it("401：第一次就暂停并说明去设置修", async () => {
    const { statuses, taskStore } = await runBriefings(401, 1);
    expect(statuses).toEqual(["paused"]);
    expect((await taskStore.listTasks())[0].error).toContain("设置 › 模型服务");
  });
});
