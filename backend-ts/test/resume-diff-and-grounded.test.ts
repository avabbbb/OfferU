// Module E Wave 2 Part E-4: 多行业差异化 Diff、外部 CLI 401 降级 BYOK、grounded 截断重试与主简历血缘。
import { afterEach, describe, expect, it } from "vitest";
import {
  applyGroundedResumeDiff,
  buildGroundedResumeDiff,
  CoreError,
  nowIso,
  runTailor,
  saveRecord,
  setResumeMedia,
  todayIso,
  type LlmClient,
  type ReasoningEngine,
  type StoredConfig,
  type TailorEvent,
} from "@offeru/core";

import { createApp } from "../src/app";
import { ConfigRuntime } from "../src/routes/config";
import type { SuperAgentService } from "../src/routes/companion/super-agent";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});
function newStore(): SqliteCoreStore {
  const s = new SqliteCoreStore(":memory:");
  stores.push(s);
  return s;
}
const ctx = () => ({ actor: "你", now: nowIso(), today: todayIso() });
const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sseEvents = (text: string): Any[] =>
  text.split("\n\n").filter(Boolean).map((block) => JSON.parse(block.replace(/^data: /, "")) as Any);

function fakeSuperAgent(engine: ReasoningEngine): SuperAgentService {
  return {
    listExecutors: () => [{ id: "agy", name: "agy", executable: "agy", available: true, headless_supported: true }],
    engine: () => engine,
  };
}

async function drainTailor(iter: AsyncIterable<TailorEvent>): Promise<TailorEvent[]> {
  const out: TailorEvent[] = [];
  for await (const event of iter) out.push(event);
  return out;
}

// ---------------------------------------------------------------------------
// a) 三个岗位共享一份混合简历：各自挑出差异化 Top hunks，无 null / 25 + / 跨领域泄漏，评分有区分
// ---------------------------------------------------------------------------

const AI_BULLETS = [
  "负责日常功能开发，参与了部分 Agent 工具调用方案整理，提升了效果。",
  "参与了部分用户访谈与竞品调研，完成了日常需求文档整理。",
];
const BE_BULLETS = [
  "负责日常接口开发，参与了部分缓存相关模块开发，提升了响应速度。",
  "参与了部分服务端功能维护，完成了日常数据库巡检。",
];
const OPS_BULLETS = [
  "参与了部分小红书社区运营工作，完成了日常内容维护。",
  "参与了部分创作者活动策划，完成了日常舆情巡检。",
];
const GAME_BULLETS = [
  "参与了部分玩家设定问答整理，完成了日常 OOC 人设审核。",
  "参与了部分世界观审校工作，完成了日常二创活动复盘。",
];

async function seedMixedResume(store: SqliteCoreStore) {
  const t = ctx();
  await saveRecord(store, { type: "profile", data: { name: "陈测试", email: "chen@example.com", city: "上海" } }, t);
  const mems: Record<string, number> = {};
  const addMem = async (key: string, title: string, body: string) => {
    const saved = await saveRecord(store, {
      type: "memory",
      data: { kind: "experience", title, body, mode: "实习", start: "2025-03", end: "2025-06", confirmed: true },
    }, t);
    mems[key] = saved.record.id;
  };
  await addMem("ai1", "星火科技（虚构） · AI 产品实习（Agent 方向）", "- 负责 AI Agent 工具调用与工作流编排方案设计，建立评测基准与 bad case 复盘机制，任务完成率提升 35%");
  await addMem("ai2", "星火科技（虚构） · AI 产品实习（用户研究方向）", "- 完成 12 场用户访谈与竞品调研，输出 3 份 PRD 并推动跨团队协作落地");
  await addMem("be1", "云杉网络（虚构） · 后端开发实习（高并发方向）", "- 负责高并发 Go 服务端接口与 Redis 缓存优化，P99 延迟从 180ms 降至 65ms，QPS 提升 3 倍");
  await addMem("be2", "云杉网络（虚构） · 后端开发实习（数据存储方向）", "- 参与 MySQL 分库分表与 Kafka 异步改造，保障核心链路高可用与数据一致性");
  await addMem("ops1", "拾光内容（虚构） · 小红书社区运营实习（活动方向）", "- 运营小红书社区创作者话题活动 8 场，内容曝光提升 120%，粉丝增长 6000+");
  await addMem("ops2", "拾光内容（虚构） · 小红书社区运营实习（内容复盘方向）", "- 搭建创作者反馈与舆情巡检流程，内容复盘覆盖 100% 重点活动");
  await addMem("game1", "幻境游戏（虚构） · 玩家与 OOC 设定实习（人设方向）", "- 维护玩家设定问答，整理 OOC 人设边界规则 30 条");
  await addMem("game2", "幻境游戏（虚构） · 玩家与 OOC 设定实习（世界观方向）", "- 参与游戏世界观审校与二创活动复盘 4 次");

  const item = (id: string, title: string, subtitle: string, bullets: string[]) => ({ id, title, subtitle, date: "2025.03 – 2025.06", location: "", bullets, text: "" });
  const resume = {
    version: 1,
    basics: { name: "陈测试", target: "求职意向：AI 产品 / 后端 / 社区运营", contacts: [{ label: "邮箱", value: "chen@example.com" }] },
    sections: [
      { id: "sec-ai", type: "internship", title: "AI 产品实习", hidden: false, items: [item("ai", "星火科技（虚构）", "AI 产品实习生", AI_BULLETS)] },
      { id: "sec-be", type: "internship", title: "后端实习", hidden: false, items: [item("be", "云杉网络（虚构）", "后端开发实习生", BE_BULLETS)] },
      { id: "sec-ops", type: "internship", title: "运营实习", hidden: false, items: [item("ops", "拾光内容（虚构）", "小红书社区运营实习生", OPS_BULLETS)] },
      { id: "sec-game", type: "internship", title: "玩家设定实习", hidden: false, items: [item("game", "幻境游戏（虚构）", "玩家社区与 OOC 设定实习生", GAME_BULLETS)] },
    ],
  };
  const doc = await saveRecord(store, { type: "doc", data: { kind: "resume", title: "混合主简历", resume } }, t);
  const saveJob = async (company: string, title: string, jd: string, tags: string[]) =>
    (await saveRecord(store, { type: "job", data: { company, title, status: "saved", jd, tags } }, t)).record;
  return {
    doc: doc.record,
    mems,
    aiJob: await saveJob("字节跳动", "AI Agent 产品实习生", "负责 AI Agent 工具调用与工作流编排方案设计，建立评测基准与 bad case 复盘；完成用户访谈与竞品调研，输出 PRD 并推动跨团队协作落地。", ["AI Agent", "产品", "评测"]),
    beJob: await saveJob("腾讯", "后端开发实习生（高并发）", "负责高并发 Go 服务端接口与 Redis 缓存优化，熟悉 MySQL、Kafka 与分布式系统，保障高可用。", ["后端", "Go", "高并发"]),
    opsJob: await saveJob("小红书", "社区内容运营实习生", "负责小红书社区内容生态运营，策划创作者话题活动与内容策略，监控舆情并做粉丝增长。", ["运营", "小红书", "社区"]),
  };
}

describe("a) multi-industry JD diff keeps role-specific hunks, clean metrics and differentiated scores", () => {
  it("Byte AI PM / Tencent backend / XHS ops pick different top hunks without null keywords or cross-domain leaks", async () => {
    const store = newStore();
    const { doc, aiJob, beJob, opsJob } = await seedMixedResume(store);

    const ai = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: aiJob.id });
    const be = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: beJob.id });
    const ops = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: opsJob.id });
    const results = [
      { name: "ai", result: ai, forbid: /后端|高并发|Redis|MySQL|OOC|人设|玩家|世界观/ },
      { name: "be", result: be, forbid: /AI Agent|PRD|用户访谈|竞品|OOC|人设|玩家|小红书|社区运营/ },
      { name: "ops", result: ops, forbid: /后端|高并发|Redis|MySQL|AI Agent|PRD|用户访谈|竞品|OOC|人设|玩家|世界观/ },
    ];

    for (const { name, result, forbid } of results) {
      expect(result.hunks.length, name).toBeGreaterThanOrEqual(2);
      for (const hunk of result.hunks) {
        expect(hunk.after_text, name).not.toBeNull();
        expect(hunk.after_text, name).not.toContain("null");
        expect(hunk.after_text, name).not.toMatch(forbid);
        expect(hunk.after_text, name).not.toMatch(/\b25 \+/);
        for (const keyword of hunk.jd_keywords_hit) expect(typeof keyword, name).toBe("string");
        expect(hunk.jd_keywords_hit.every((k) => Boolean(k)), name).toBe(true);
      }
      expect(JSON.stringify(result.hunks), name).not.toContain("[null]");
      expect(JSON.stringify(result.hunks), name).not.toContain("25 +");
      expect(JSON.stringify(result.role_intelligence), name).not.toContain("线上容灾与灰度回滚细节");
      expect(result.factuality_summary.passed, name).toBe(true);
      expect(result.factuality_summary.factuality_score, name).toBeGreaterThan(0);
    }

    // 三个岗位各有自己的 hunk 组合，而不是按文档顺序取同一组前 N 条。
    const signatures = [ai, be, ops].map((r) => r.hunks.map((h) => `${h.item_id}:${h.after_text}`).sort().join("\n"));
    expect(new Set(signatures).size).toBe(3);
    expect(ai.hunks.some((h) => h.item_id === "ai")).toBe(true);
    expect(be.hunks.some((h) => h.item_id === "be")).toBe(true);
    expect(ops.hunks.some((h) => h.item_id === "ops")).toBe(true);

    // 角色情报卡也不跨领域：运营岗不出现 OOC/后端，后端岗不出现 OOC/运营。
    expect(JSON.stringify(ops.role_intelligence)).not.toMatch(/OOC|人设|玩家|后端|高并发/);
    expect(JSON.stringify(be.role_intelligence)).not.toMatch(/OOC|人设|玩家|小红书/);
    expect(JSON.stringify(ai.role_intelligence)).not.toMatch(/OOC|人设|玩家/);
    expect(ops.role_intelligence.common_ground.map((x) => x.skill).join("")).toContain("社区");
    expect(be.role_intelligence.common_ground.map((x) => x.skill).join("")).toContain("高并发");
    expect(ai.role_intelligence.common_ground.map((x) => x.skill).join("")).toContain("Agent");

    // 评分随 JD 匹配度拉开差异，且改写后都高于改写前。
    const before = [ai.score_before, be.score_before, ops.score_before];
    const after = [ai.score_after_all, be.score_after_all, ops.score_after_all];
    expect(new Set(before).size).toBe(3);
    expect(new Set(after).size).toBe(3);
    for (let i = 0; i < 3; i += 1) expect(after[i]).toBeGreaterThan(before[i]);
  });

  it("BM25 + is not extracted as a 25 + metric, and empty skill matches produce [] not [null]", async () => {
    const store = newStore();
    const t = ctx();
    await saveRecord(store, { type: "profile", data: { name: "林测试" } }, t);
    await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "校园检索助手 · 检索优化", body: "- 使用 BM25 + 向量混合检索优化召回，命中率提升 20%", confirmed: true },
    }, t);
    const doc = (await saveRecord(store, {
      type: "doc",
      data: {
        kind: "resume",
        title: "检索简历",
        resume: {
          version: 1,
          basics: { name: "林测试", target: "", contacts: [] },
          sections: [{ id: "s1", type: "project", title: "项目经历", items: [{
            id: "i1", title: "校园检索助手", subtitle: "检索优化", date: "", location: "",
            bullets: ["**检索方案**：使用 BM25 + 向量混合检索优化召回。"], text: "",
          }] }],
        },
      },
    }, t)).record;
    const ragJob = (await saveRecord(store, { type: "job", data: { company: "某公司", title: "检索实习生", jd: "负责 RAG 检索召回与知识库优化" } }, t)).record;
    const preview = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: ragJob.id });
    expect(preview.hunks.length).toBeGreaterThan(0);
    const first = preview.hunks[0];
    expect(first.before_text).toContain("BM25 +");
    expect(first.why_changed).not.toContain("25 +");
    expect(JSON.stringify(first)).not.toContain("[null]");
    expect(first.jd_keywords_hit.every((k) => typeof k === "string" && k.length > 0)).toBe(true);

    // No catalog match at all -> matchedSkills empty -> jd_keywords_hit must be [] (never [null]).
    const plainJob = (await saveRecord(store, { type: "job", data: { company: "某单位", title: "行政助理", jd: "负责日常行政事务与档案整理" } }, t)).record;
    const plainPreview = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: plainJob.id });
    for (const hunk of plainPreview.hunks) {
      expect(hunk.jd_keywords_hit).toEqual([]);
      expect(hunk.jd_keywords_hit).not.toContain(null);
    }
  });

  it("multi-sentence memory focuses the bullet-relevant clause without method aside, and a sibling bullet can use another clause of the same memory", async () => {
    const store = newStore();
    const t = ctx();
    await saveRecord(store, { type: "profile", data: { name: "陈测试" } }, t);
    await saveRecord(store, {
      type: "memory",
      data: {
        kind: "experience", title: "星云科技 · AI产品实习生", confirmed: true,
        body: "参与直播活动运营，场均观看人数 460，满意度 4.6/5.0，点击率提升 18%，使用 BM25 + 向量检索整理知识库。协助优化 API 接口文档与测试流程。",
      },
    }, t);
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "字节跳动", title: "AI产品经理实习生", jd: "负责 AI 产品需求分析、PRD 撰写与指标分析，提升点击率（CTR）和用户满意度，熟悉知识库与 RAG 评测、A/B 测试。" },
    }, t)).record;
    const doc = (await saveRecord(store, {
      type: "doc",
      data: {
        kind: "resume", title: "主简历",
        resume: {
          version: 1, basics: { name: "陈测试", contacts: [] },
          sections: [{
            id: "intern", type: "internship", title: "实习经历", items: [{
              id: "i1", title: "星云科技", subtitle: "AI产品实习生", date: "", location: "", text: "",
              bullets: [
                "参与了部分直播活动运营赋能工作，协助整理观看数据与复盘。",
                "参与优化后台接口文档与测试验收工作，配合研发推进联调。",
              ],
            }],
          }],
        },
      },
    }, t)).record;
    const preview = await buildGroundedResumeDiff(store, { docId: doc.id, jobId: job.id });
    const after = preview.hunks.map((h) => h.after_text);
    expect(after).toContain("参与直播活动运营，场均观看人数 460，满意度 4.6/5.0，点击率提升 18%。");
    expect(after).toContain("协助优化 API 接口文档与测试流程。");
    expect(JSON.stringify(preview.hunks)).not.toContain("BM25 +");
    expect(JSON.stringify(preview.hunks)).not.toContain("[null]");
  });
});

// ---------------------------------------------------------------------------
// b) 外部 CLI 401 + BYOK 正常 → /api/resume/:id/tailor 3/3 成功；并尊重 preferred_executor
// ---------------------------------------------------------------------------

function failingExternalEngine(counter: { calls: number }): SuperAgentService {
  const engine: ReasoningEngine = {
    origin: "external_agent",
    name: "agy",
    model: "test",
    async complete() {
      counter.calls += 1;
      throw new CoreError("外部 CLI 调用失败：HTTP 401 unauthorized", "upstream");
    },
  };
  return fakeSuperAgent(engine);
}

const DRAFT_OK = "# 张三\n\n## 实习经历\n\n### 某银行 | 测试实习生\n\n- 编写测试用例\n";

function byokLlm(counter: { drafts: number; reviews: number }): LlmClient {
  return {
    provider: "deepseek",
    model: "fake",
    async chat(_messages, options) {
      if (options?.json) {
        counter.reviews += 1;
        return JSON.stringify({ edits: [], notes: {}, asks: [] });
      }
      counter.drafts += 1;
      return DRAFT_OK;
    },
  };
}

async function seedTailorStore(store: SqliteCoreStore) {
  const t = ctx();
  await saveRecord(store, { type: "profile", data: { name: "张三", email: "zhang@example.com" } }, t);
  await saveRecord(store, { type: "memory", data: { kind: "experience", title: "某银行 | 测试实习生", body: "- 编写测试用例", confirmed: true } }, t);
  const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "后端开发", jd: "负责高并发 Go 服务开发，熟悉 Redis" } }, t)).record;
  const doc = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: DRAFT_OK } }, t)).record;
  return { job, doc };
}

describe("b) tailor route uses policy engine and degrades external CLI fatal failures to BYOK", () => {
  it("external CLI 401 while BYOK works: POST /api/resume/:doc_id/tailor succeeds 3/3 times", async () => {
    let success = 0;
    for (let round = 0; round < 3; round += 1) {
      const store = newStore();
      const { job, doc } = await seedTailorStore(store);
      const external = { calls: 0 };
      const byok = { drafts: 0, reviews: 0 };
      const config = new ConfigRuntime(
        { load: async () => ({ autonomy_policy: { preferred_executor: "external" } } as unknown as StoredConfig), save: async () => {} },
        async () => new Response("{}"),
      );
      const app = createApp({
        store,
        runtime: "node",
        storage: "sqlite",
        llm: () => byokLlm(byok),
        superAgent: failingExternalEngine(external),
        config,
      });
      const res = await app.request(`/api/resume/${doc.id}/tailor`, json({ job_id: job.id }));
      expect(res.status).toBe(200);
      const events = sseEvents(await res.text());
      const last = events.at(-1)!;
      expect(last?.type).toBe("done");
      expect(external.calls).toBeGreaterThanOrEqual(1);
      expect(byok.drafts).toBeGreaterThanOrEqual(1);
      expect(byok.reviews).toBeGreaterThanOrEqual(1);
      const saved = await store.get("doc", Number(last.doc_id));
      expect(saved?.job_id).toBe(job.id);
      expect(saved?.source_resume_id).toBe(doc.id);
      expect(saved?.origin).toBe("tailored_copy");
      success += 1;
    }
    expect(success).toBe(3);
  });

  it("preferred_executor=builtin keeps the external CLI untouched and still reports invalid BYOK key clearly", async () => {
    const store = newStore();
    const { job, doc } = await seedTailorStore(store);
    const external = { calls: 0 };
    const config = new ConfigRuntime(
      { load: async () => ({ autonomy_policy: { preferred_executor: "builtin" } } as unknown as StoredConfig), save: async () => {} },
      async () => new Response("{}"),
    );
    const denyLlm: LlmClient = {
      provider: "deepseek",
      model: "fake",
      async chat() {
        throw new CoreError("模型 API Key 无效（HTTP 401）", "forbidden");
      },
    };
    const app = createApp({
      store,
      runtime: "node",
      storage: "sqlite",
      llm: () => denyLlm,
      superAgent: failingExternalEngine(external),
      config,
    });
    const res = await app.request(`/api/resume/${doc.id}/tailor`, json({ job_id: job.id }));
    expect(res.status).toBe(200);
    const events = sseEvents(await res.text());
    expect(events.at(-1)?.type).toBe("error");
    expect(String(events.at(-1)?.message)).toContain("401");
    expect(external.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// c) tailor-grounded 截断 JSON 重试一次 + 保留 style / 联系方式 / GitHub 作品集 / GPA / 教育 / 日期副标题 / 血缘
// ---------------------------------------------------------------------------

function groundedEngine(options: {
  onSkillCall?: (call: number) => string | null;
  onRiCall?: () => string | null;
} = {}): { service: SuperAgentService; counts: { ri: number; skill: number } } {
  const counts = { ri: 0, skill: 0 };
  const engine: ReasoningEngine = {
    origin: "external_agent",
    name: "agy",
    model: "test",
    async complete(req) {
      const prompt = `${req.systemPrompt}\n${req.userPrompt}`;
      if (req.systemPrompt.includes("岗位情报与职级对标")) {
        counts.ri += 1;
        return {
          text: options.onRiCall?.() ?? JSON.stringify({
            common_ground: [{ skill: "Go 后端开发", evidence_note: "S1" }],
            role_delta: [],
            senior_benchmark: [],
            evidence_gaps: [],
            capability_matrix: [],
          }),
          executor: "agy", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1,
        };
      }
      counts.skill += 1;
      const text = options.onSkillCall?.(counts.skill) ?? "{}";
      return {
        text,
        executor: "agy", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1,
      };
    },
  };
  return { service: fakeSuperAgent(engine), counts };
}

async function seedGroundedStore(store: SqliteCoreStore, withMaster: boolean) {
  const t = ctx();
  await saveRecord(store, { type: "profile", data: withMaster ? { city: "北京" } : {} }, t);
  const edu = await saveRecord(store, {
    type: "memory",
    data: {
      kind: "education",
      title: "北京测试大学 · 计算机科学与技术 · 本科",
      body: "- 主修课程：数据结构、操作系统",
      start: "2023-09",
      end: "2027-06",
      mode: "全日制",
      confirmed: true,
    },
  }, t);
  const exp = await saveRecord(store, {
    type: "memory",
    data: {
      kind: "experience",
      title: "某云科技",
      body: "- 负责高并发 Go 服务端接口开发，P99 延迟降低 40%\n- 参与 Redis 缓存与 MySQL 查询优化",
      mode: "实习",
      confirmed: true,
    },
  }, t);
  const job = (await saveRecord(store, {
    type: "job",
    data: { company: "美团", title: "后端开发实习生", status: "saved", jd: "负责高并发 Go 服务端接口开发，熟悉 Redis 与 MySQL" },
  }, t)).record;
  let master: Any = null;
  if (withMaster) {
    master = (await saveRecord(store, {
      type: "doc",
      data: {
        kind: "resume",
        title: "原版主简历",
        style: { template: "notion", linkStyle: "pill", logoPosition: "left" },
        resume: {
          version: 1,
          basics: {
            name: "周测试",
            target: "求职意向：后端开发实习生",
            contacts: [
              { label: "电话", value: "139-1111-2222" },
              { label: "邮箱", value: "zhou@example.com" },
              { label: "GitHub", value: "github.com/zhoutest" },
              { label: "作品集", value: "https://portfolio.example.com/zhou" },
            ],
          },
          sections: [
            { id: "edu", type: "education", title: "教育经历", hidden: false, items: [{
              id: "edu1", title: "北京测试大学", subtitle: "计算机科学与技术 · 本科", date: "2022.09 – 2026.06", location: "北京",
              bullets: ["主修课程：数据结构、操作系统、数据库系统（GPA 3.8/4.0）"], text: "",
            }] },
            { id: "exp", type: "internship", title: "实习经历", hidden: false, items: [{
              id: "exp1", title: "某云科技", subtitle: "后端开发实习生", date: "2025.06 – 2025.09", location: "北京",
              bullets: ["负责日常接口开发，参与了部分服务维护。"], text: "",
            }] },
            { id: "skills", type: "skills", title: "专业技能", hidden: false, items: [{
              id: "sk1", title: "语言与工具", subtitle: "", date: "", location: "",
              bullets: ["Go、Python、Redis、MySQL"], text: "",
            }] },
          ],
        },
      },
    }, t)).record;
  }
  return { job, master, edu: edu.record, exp: exp.record };
}

function groundedValidPayload(expId: number): string {
  return JSON.stringify({
    quadrant_mapping: [
      {
        requirement: "Go 高并发服务端",
        quadrant: "full_match",
        matched_memory_ids: [expId],
        authentic_phrasing: "Go 高并发服务端接口",
        scoped_bullet: "负责高并发 Go 服务端接口开发，P99 延迟降低 40%",
      },
      {
        requirement: "Redis 与 MySQL",
        quadrant: "partial_match",
        matched_memory_ids: [expId],
        authentic_phrasing: "Redis 缓存与 MySQL 优化",
        scoped_bullet: "参与 Redis 缓存与 MySQL 查询优化",
      },
    ],
    tailored_bullets: [
      "负责高并发 Go 服务端接口开发，P99 延迟降低 40%",
      "参与 Redis 缓存与 MySQL 查询优化",
    ],
    socratic_asks: [],
  });
}

describe("c) tailor-grounded retries truncated JSON once and preserves master resume details", () => {
  it("retries on truncated/non-JSON output (>= 2 skill calls), saves 3/3 ready doc with links, GPA, education, dates and lineage", async () => {
    for (let round = 0; round < 3; round += 1) {
      const store = newStore();
      const { job, master, exp } = await seedGroundedStore(store, true);
      const engine = groundedEngine({
        onSkillCall: (call) => (call === 1 ? `{"quadrant_mapping":[{"requirement":"Go 高并发服务端","quadrant":"full_match","matched_memory_ids":[${exp.id}],"authentic_phrasing":"Go 高并发服务端接口","scoped_bullet":"负责高并发 Go 服务端接口开发，P99 延迟降低 40%"}],"tailored_bullets":["负责高并发 Go 服务端接口开发` : groundedValidPayload(exp.id)),
      });
      const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent: engine.service });
      const res = await app.request(`/api/agent/jobs/${job.id}/tailor-grounded`, json({}));
      expect(res.status).toBe(200);
      const out = await res.json() as Any;
      expect(engine.counts.skill).toBeGreaterThanOrEqual(2);
      expect(out.resume_doc_id).toBeGreaterThan(0);
      expect(out.tailored_bullets.length).toBeGreaterThanOrEqual(2);

      const doc = await store.get("doc", Number(out.resume_doc_id));
      expect(doc?.job_id).toBe(job.id);
      expect(doc?.source_resume_id).toBe(master.id);
      expect(doc?.origin).toBe("tailored_copy");
      expect(doc?.style).toMatchObject({ template: "notion", linkStyle: "pill", logoPosition: "left" });

      const resume = doc?.resume as Any;
      expect(resume.basics.name).toBe("周测试");
      const contactValues = (resume.basics.contacts as Array<{ label: string; value: string }>).map((c) => c.value);
      expect(contactValues).toContain("github.com/zhoutest");
      expect(contactValues).toContain("https://portfolio.example.com/zhou");
      expect(contactValues).toContain("139-1111-2222");
      const serialized = JSON.stringify(resume);
      expect(serialized).toContain("北京测试大学");
      expect(serialized).toContain("GPA 3.8/4.0");
      const skillsSection = (resume.sections as Any[]).find((s) => s.type === "skills");
      expect(skillsSection?.title).toBe("专业技能");
      expect(skillsSection?.items?.[0]?.bullets).toContain("Go、Python、Redis、MySQL");
      const expItem = (resume.sections as Any[]).flatMap((s) => s.items as Any[]).find((it) => String(it.title).includes("某云科技"));
      expect(expItem?.subtitle).toContain("后端开发实习生");
      expect(expItem?.date).toContain("2025.06");
      expect(expItem?.date).toContain("2025.09");
      // Original master is untouched.
      const masterAfter = await store.get("doc", master.id);
      expect(JSON.stringify(masterAfter?.resume)).toContain("负责日常接口开发");
    }
  });

  it("without any master resume: falls back to 候选人 and keeps the missing-name warning", async () => {
    const store = newStore();
    const { job, exp } = await seedGroundedStore(store, false);
    const engine = groundedEngine({ onSkillCall: () => groundedValidPayload(exp.id) });
    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent: engine.service });
    const res = await app.request(`/api/agent/jobs/${job.id}/tailor-grounded`, json({}));
    expect(res.status).toBe(200);
    const out = await res.json() as Any;
    expect(out.resume_doc_id).toBeGreaterThan(0);
    expect((out.warnings ?? []).join("\n")).toContain("姓名");
    const doc = await store.get("doc", Number(out.resume_doc_id));
    expect((doc?.resume as Any)?.basics?.name).toBe("候选人");
    expect(doc?.source_resume_id).toBeUndefined();
    expect(doc?.origin).toBe("tailored_copy");
  });
});

// ---------------------------------------------------------------------------
// d) diff clone / tailor target / grounded materialize 都写入 source_resume_id + origin
// ---------------------------------------------------------------------------

describe("d) tailored copies always record master-resume lineage", () => {
  it("applyGroundedResumeDiff clone writes source_resume_id and origin", async () => {
    const store = newStore();
    const t = ctx();
    const master = (await saveRecord(store, {
      type: "doc",
      data: {
        kind: "resume",
        title: "主简历",
        style: { template: "kami" },
        resume: {
          version: 1,
          basics: { name: "张三", target: "", contacts: [] },
          sections: [{ id: "s1", type: "internship", title: "实习经历", items: [{
            id: "i1", title: "某银行", subtitle: "测试实习生", date: "", location: "", bullets: ["负责日常功能开发"], text: "",
          }] }],
        },
      },
    }, t)).record;
    const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "后端开发", jd: "高并发服务" } }, t)).record;
    const applied = await applyGroundedResumeDiff(store, {
      docId: master.id,
      jobId: job.id,
      edits: [{ section_id: "s1", item_id: "i1", bullet_index: 0, before_text: "负责日常功能开发", after_text: "负责落地支付对账功能" }],
    }, t);
    expect(applied.cloned).toBe(true);
    const cloned = await store.get("doc", applied.doc_id);
    expect(cloned?.job_id).toBe(job.id);
    expect(cloned?.source_resume_id).toBe(master.id);
    expect(cloned?.origin).toBe("tailored_copy");
    expect(cloned?.style).toEqual({ template: "kami" });
  });

  it("runTailor target() creates a job copy with source_resume_id and origin", async () => {
    const store = newStore();
    const { job, doc } = await seedTailorStore(store);
    const llm = byokLlm({ drafts: 0, reviews: 0 });
    const events = await drainTailor(runTailor({ store, llm, deadlineMs: 5000, actor: "Agent", skills: [] } as Any, doc.id, job.id));
    const done = events.at(-1) as Extract<TailorEvent, { type: "done" }>;
    expect(done.type).toBe("done");
    expect(done.doc_id).not.toBe(doc.id);
    const saved = await store.get("doc", done.doc_id);
    expect(saved?.job_id).toBe(job.id);
    expect(saved?.source_resume_id).toBe(doc.id);
    expect(saved?.origin).toBe("tailored_copy");
  });

  it("grounded materialize on a new job copy writes source_resume_id and origin", async () => {
    const store = newStore();
    const { job, master, exp } = await seedGroundedStore(store, true);
    const engine = groundedEngine({ onSkillCall: () => groundedValidPayload(exp.id) });
    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent: engine.service });
    const res = await app.request(`/api/agent/jobs/${job.id}/tailor-grounded`, json({}));
    expect(res.status).toBe(200);
    const out = await res.json() as Any;
    const doc = await store.get("doc", Number(out.resume_doc_id));
    expect(doc?.source_resume_id).toBe(master.id);
    expect(doc?.origin).toBe("tailored_copy");
  });
});

// ---------------------------------------------------------------------------
// E08 helper alignment: BYOA media lock + tailor_resume base master selection
// ---------------------------------------------------------------------------

describe("E08 master-resume predicate alignment", () => {
  it("derived copies are not locked as master; allow_original_edit requires the internal host flag to overwrite master", async () => {
    const store = newStore();
    const t = ctx();
    const master = (await saveRecord(store, {
      type: "doc",
      data: { kind: "resume", title: "原版主简历", body: "# 张三\n\n## 教育\n", style: { template: "kami" } },
    }, t)).record;
    const derived = (await saveRecord(store, {
      type: "doc",
      data: { kind: "resume", title: "派生副本", body: "# 张三\n\n## 教育\n", source_resume_id: master.id, origin: "tailored_copy" },
    }, t)).record;
    const deps = { store, ctx: { actor: "Agent", now: nowIso(), today: todayIso() } } as Any;

    // A derived copy is not an original master resume -> direct media edit, no clone.
    const derivedOut = await setResumeMedia(deps, { doc_id: derived.id, template: "notion" });
    expect(derivedOut.cloned_from_original).toBe(false);
    expect((await store.get("doc", derived.id))?.style).toMatchObject({ template: "notion" });

    // Unauthorized Agent trying allow_original_edit on the original master still gets 403.
    await expect(setResumeMedia(deps, { doc_id: master.id, template: "notion", allow_original_edit: true }))
      .rejects.toMatchObject({ code: "forbidden" });
    // Host-provided internal flag (full permission / approved card) is passed through.
    const allowed = await setResumeMedia({ ...deps, allowMasterResumeOverwrite: true }, { doc_id: master.id, template: "notion", allow_original_edit: true });
    expect(allowed.cloned_from_original).toBe(false);
    expect((await store.get("doc", master.id))?.style).toMatchObject({ template: "notion" });
  });

  it("tailor_resume only treats an original master as the base resume, not a derived copy", async () => {
    const store = newStore();
    const t = ctx();
    await saveRecord(store, {
      type: "doc",
      data: { kind: "resume", title: "旧主简历副本", body: "# 张三\n\n## 教育\n", source_resume_id: 99, origin: "tailored_copy" },
    }, t);
    const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "后端", jd: "Go 后端" } }, t)).record;
    const llm = byokLlm({ drafts: 0, reviews: 0 });
    await expect(callTool("tailor_resume", { job_id: job.id }, { store, llm: () => llm }, "Agent"))
      .rejects.toThrow(/tailor_resume_grounded/);
  });
});
