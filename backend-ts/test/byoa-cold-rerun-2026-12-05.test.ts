// 冷启动 BYOA 修后复测（2026-12-05，main b7a29218，/workspace/work/eval/cold-byoa-2026-12-05.md「修后复测」）：
// 复测时外置 Agent 还会碰到的小问题。
import { afterEach, describe, expect, it } from "vitest";
import { discoverPublicOpportunities, nowIso, runZeroTokenJobTriage, saveRecord, todayIso, type ReasoningEngine } from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import type { SuperAgentService } from "../src/routes/companion/super-agent";

let stores: SqliteCoreStore[] = [];
afterEach(() => { for (const s of stores) s.close(); stores = []; });
function newStore() { const s = new SqliteCoreStore(":memory:"); stores.push(s); return s; }
const ctx = () => ({ actor: "你", now: nowIso(), today: todayIso() });

function fakeSuperAgent(responder: (prompt: string) => string): SuperAgentService {
  const engine: ReasoningEngine = {
    origin: "external_agent", name: "agy", model: "test",
    async complete(req) {
      return { text: responder(`${req.systemPrompt}\n${req.userPrompt}`), executor: "agy", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1 };
    },
  };
  return { listExecutors: () => [{ id: "agy", name: "agy", executable: "agy", available: true, headless_supported: true }], engine: () => engine };
}

describe("triage keeps hash-route job links apart", () => {
  it("does not mark 米哈游 #/position/7783 and #/position/9912 as duplicates of #/position/9030", async () => {
    const store = newStore();
    for (const [title, id] of [["AI 产品工程师", "9030"], ["AI应用产品经理", "7783"], ["AI产品经理", "9912"]] as const) {
      await saveRecord(store, { type: "job", data: { company: "米哈游", title, status: "saved", url: `https://jobs.mihoyo.com/#/position/${id}`, jd: "负责 AI 应用" } }, ctx());
    }
    // 同一岗位带普通锚点仍算重复。
    await saveRecord(store, { type: "job", data: { company: "某公司", title: "运营", status: "saved", url: "https://example.com/jobs/1" } }, ctx());
    await saveRecord(store, { type: "job", data: { company: "某公司 B", title: "运营 B", status: "saved", url: "https://example.com/jobs/1#apply" } }, ctx());
    const out = await runZeroTokenJobTriage(store);
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const mihoyo = all.filter((j) => j.company === "米哈游");
    expect(mihoyo).toHaveLength(3);
    for (const j of mihoyo) expect(j.duplicate_of_job_id).toBeNull();
    expect(all.find((j) => j.company === "某公司 B")?.duplicate_of_job_id).not.toBeNull();
  });
});

describe("draft_email", () => {
  function appWith(store: SqliteCoreStore) {
    const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => null });
    return async (name: string, body: unknown) => {
      const res = await app.request(`/api/tools/${name}`, { method: "POST", headers: { "Content-Type": "application/json", "x-offeru-actor": "agent" }, body: JSON.stringify(body) });
      return (await res.json()) as Record<string, any>;
    };
  }
  it("does not stack a second closing on a greeting that already ends with 期待沟通", async () => {
    const store = newStore();
    const post = appWith(store);
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理", notes: "投递邮箱：hr@example.com", greeting: "您好，我是华南师范大学软件工程本科毕业生，沉淀三套 SOP。期待沟通。" } })).record;
    const out = await post("draft_email", { job_id: job.id });
    expect(out.body).toContain("期待沟通。");
    expect(out.body).not.toContain("期待您的回复");
  });
  it("points to tailor_resume_grounded when there is no resume", async () => {
    const store = newStore();
    const post = appWith(store);
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理", notes: "投递邮箱：hr@example.com" } })).record;
    const out = await post("draft_email", { job_id: job.id });
    expect(out.missing.join("\n")).toContain("tailor_resume_grounded");
    expect(out.body).toContain("期待您的回复");
  });
});

describe("tailor_resume_grounded says when the resume header has no name", () => {
  async function run(profile: Record<string, unknown> | null) {
    const store = newStore();
    if (profile) await saveRecord(store, { type: "profile", data: profile }, ctx());
    const mem = await saveRecord(store, { type: "memory", data: { kind: "experience", title: "某中心 · AI 产品", body: "- 沉淀三套 SOP，交付从 60 天压缩至 4 天", start: "2025-07", end: "至今", mode: "全职" } }, ctx());
    const job = await saveRecord(store, { type: "job", data: { company: "米哈游", title: "AI应用产品经理", status: "saved", jd: "把 Workflow 升级为产品" } }, ctx());
    const superAgent = fakeSuperAgent((prompt) => prompt.includes("岗位情报与职级对标")
      ? JSON.stringify({ common_ground: [{ skill: "Workflow 产品化", evidence_note: "S1" }], role_delta: [], senior_benchmark: [], evidence_gaps: [], capability_matrix: [] })
      : JSON.stringify({
        quadrant_mapping: [{ requirement: "Workflow 产品化", quadrant: "full_match", matched_memory_ids: [mem.record.id], authentic_phrasing: "SOP", scoped_bullet: "沉淀三套 SOP，交付从 60 天压缩至 4 天" }],
        tailored_bullets: ["沉淀三套 SOP，交付从 60 天压缩至 4 天"], socratic_asks: [],
      }));
    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent });
    const res = await app.request(`/api/agent/jobs/${job.record.id}/tailor-grounded`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return (await res.json()) as { resume_doc_id?: number; warnings?: string[] };
  }
  it("warns with no profile", async () => {
    const out = await run(null);
    expect(out.resume_doc_id).toBeGreaterThan(0);
    expect((out.warnings ?? []).join("\n")).toContain("姓名");
  });
  it("stays quiet when name and contact are there", async () => {
    const out = await run({ name: "张测试", email: "zhangtest@example.com" });
    expect(out.warnings).toBeUndefined();
  });
});

describe("discover_opportunities without a goal", () => {
  it("says how to proceed without a goal and that search is not configured", async () => {
    const store = newStore();
    const out = await discoverPublicOpportunities(store, null);
    expect(out.message).toContain("career_goal");
    expect(out.message).toContain("queries");
    expect(out.message).toContain("搜索");
    expect(out.search_available).toBe(false);
  });
});
