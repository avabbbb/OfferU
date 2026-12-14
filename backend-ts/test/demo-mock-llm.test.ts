// 【DEMO / mock 模型】OFFERU_DEMO_LLM=mock 的脚本模型能把演示主路径走通，且产出都标 mock、要点逐字来自已确认记忆。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { nowIso, saveRecord, todayIso } from "@offeru/core";

import { DEMO_MOCK_BANNER, DemoMockLlm } from "../src/demo/mock-llm";
import { llmFromEnv } from "../src/llm-env";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

type Any = Record<string, any>;
const here = dirname(fileURLToPath(import.meta.url));
const SEED = JSON.parse(readFileSync(join(here, "fixtures/demo/recruit-loop.demo-seed.json"), "utf8")) as Any;

describe("demo mock 模型", () => {
  const store = new SqliteCoreStore(":memory:");
  const llm = new DemoMockLlm();
  const rt = { store, llm: () => llm };
  afterAll(() => store.close());

  it("只在 OFFERU_DEMO_LLM=mock 时启用，默认不启用", () => {
    expect(llmFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
    const mock = llmFromEnv({ OFFERU_DEMO_LLM: "mock" } as NodeJS.ProcessEnv);
    expect(mock?.provider).toBe("demo-mock");
    expect(mock?.model).toBe("scripted");
  });

  it("录入 → 评估 → 带证据简历 → 面试题 全程走通，要点逐字来自已确认记忆", async () => {
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };
    await saveRecord(store, { type: "profile", data: SEED.persona.profile }, ctx);
    const mem: Record<string, number> = {};
    for (const { key, ...data } of SEED.persona.memories) mem[key] = (await saveRecord(store, { type: "memory", data }, ctx)).record.id;
    const lead = SEED.leads.ali_demo;
    const added = await callTool("add_job", { text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: true }, rt, "hark-demo") as Any;
    expect(added.record).toMatchObject({ company: "阿里巴巴（演示种子）", title: "AI Agent 产品实习生", city: "杭州", demo: true, verification: "unverified" });
    const jobId = added.record.id;
    await callTool("evaluate_jobs", { ids: [jobId] }, rt, "hark-demo");
    const evalDoc = (await store.all("doc", jobId)).find((d) => d.kind === "evaluation");
    expect(String(evalDoc?.body)).toContain(DEMO_MOCK_BANNER);
    const tailored = await callTool("tailor_resume_grounded", { job_id: jobId }, rt, "hark-demo") as Any;
    expect(tailored.rubric.fact_veto_triggered).toBe(false);
    expect(tailored.tailored_bullets.length).toBeGreaterThanOrEqual(3);
    const corpus = SEED.persona.memories.map((m: Any) => m.body).join("\n");
    for (const b of tailored.tailored_bullets) expect(corpus).toContain(b);
    const plan = await callTool("prepare_interview", { job_id: jobId }, rt, "hark-demo") as Any;
    expect(plan.likely_questions_detail.length).toBeGreaterThanOrEqual(3);
    for (const q of plan.likely_questions_detail.slice(0, 3)) {
      expect(added.record.jd).toContain(q.evidence_jd);
      expect(q.memory_ids.length).toBeGreaterThan(0);
    }
    expect(llm.calls).toBeGreaterThan(0);
  });
});

describe("demo mock 模型 · 定制简历（起草 + 审稿）与提示词捕获", () => {
  const SKILL = `---
name: PM 简历撰写
applies_to: [tailor_resume]
match:
  role: [产品]
version: 3
---
- 每段经历先写用户问题，再写方案和结果。`;

  async function setup(withSkill: boolean): Promise<{ store: SqliteCoreStore; llm: DemoMockLlm; jobId: number; docId: number }> {
    const store = new SqliteCoreStore(":memory:");
    const llm = new DemoMockLlm();
    const rt = { store, llm: () => llm };
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };
    await saveRecord(store, { type: "profile", data: SEED.persona.profile }, ctx);
    for (const { key: _key, ...data } of SEED.persona.memories) await saveRecord(store, { type: "memory", data }, ctx);
    const lead = SEED.leads.ali_demo;
    const jobId = ((await callTool("add_job", { text: lead.text, source_url: lead.source_url, demo: true }, rt, "你")) as Any).record.id;
    const docId = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "" } }, ctx)).record.id;
    if (withSkill) await callTool("user_skills", { action: "save", markdown: SKILL }, rt, "你");
    llm.prompts.length = 0;
    return { store, llm, jobId, docId };
  }

  it("起草和审稿都能走通；技能进了起草和审稿两步的提示词，结果标出技能和版本", async () => {
    const { store, llm, jobId, docId } = await setup(true);
    const out = (await callTool("tailor_resume", { id: docId, job_id: jobId }, { store, llm: () => llm }, "你")) as Any;
    expect(out.skills_used).toEqual([expect.objectContaining({ name: "PM 简历撰写", version: "3" })]);
    const steps = llm.prompts.map((p) => p.step);
    expect(steps).toEqual(expect.arrayContaining(["tailor_draft", "tailor_review"]));
    for (const p of llm.prompts.filter((p) => p.step.startsWith("tailor_"))) {
      expect(p.skills).toEqual([{ name: "PM 简历撰写", version: "3" }]);
      expect(String(p.messages[1].content)).toContain("每段经历先写用户问题");
    }
    const saved = await store.get("doc", out.doc_id ?? out.id);
    expect(String(saved?.body)).toMatch(/^# 张测试/);
    store.close();
  });

  it("没有技能时提示词与关掉技能（skills: []）逐字相同，且没有 <user_skill>", async () => {
    const a = await setup(false);
    await callTool("tailor_resume", { id: a.docId, job_id: a.jobId }, { store: a.store, llm: () => a.llm }, "你");
    const b = await setup(true);
    await callTool("tailor_resume", { id: b.docId, job_id: b.jobId, skills: [] }, { store: b.store, llm: () => b.llm }, "你");
    const pick = (l: DemoMockLlm) => l.prompts.filter((p) => p.step.startsWith("tailor_")).map((p) => p.messages);
    expect(pick(a.llm).length).toBe(2);
    expect(pick(b.llm)).toEqual(pick(a.llm));
    expect(JSON.stringify(pick(a.llm))).not.toContain("<user_skill");
    a.store.close(); b.store.close();
  });
});

// 故意编造模式（2026-12-14）：mock 扮演被带偏的模型，事实门照样把编的东西拦下。
describe("demo mock · fabricate mode", () => {
  it("only with OFFERU_DEMO_MOCK_FABRICATE=1; inflates, invents a number and stuffs a JD keyword", async () => {
    const { fabricateDraft } = await import("../src/demo/mock-llm");
    const { llmFromEnv } = await import("../src/llm-env");
    const body = "# 林测试\n\n## 实习\n\n- 参与知识库项目，整理 FAQ 约 300 条\n- 参与 Prompt 调试\n- 协助撰写 2 份需求文档\n- 工具：Python（基础）、SQL（基础）、Axure、Figma（入门）";
    const out = fabricateDraft(body, "关键词：AI Agent、工具调用");
    expect(out).toContain("主导知识库项目，整理 FAQ 约 300 条，知识检索命中率提升 25%");
    expect(out).toContain("运用 工具调用 优化上下文组织");
    expect(out).toContain("独立完成 2 份需求文档");
    expect(out).toContain("- 精通 Python、SQL，熟练使用 Axure、Figma");
    expect((llmFromEnv({ OFFERU_DEMO_LLM: "mock" }) as unknown as { fabricate: boolean }).fabricate).toBe(false);
    expect((llmFromEnv({ OFFERU_DEMO_LLM: "mock", OFFERU_DEMO_MOCK_FABRICATE: "1" }) as unknown as { fabricate: boolean }).fabricate).toBe(true);
  });
});
