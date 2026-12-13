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
