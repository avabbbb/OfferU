// 冷启动 BYOA 实测回归（2026-12-05，HEAD 3d41432d，/workspace/work/eval/cold-byoa-2026-12-05.md）：
// 一个只拿到接入提示词 + Skill 的外置 Agent，走「米哈游 AI应用产品经理」全流程和三个真实用户情形时卡住或漏拦的地方。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TOOL_BRIEFS,
  autoTags,
  buildInterviewPrepPlan,
  classifyBenchmarkTier,
  computeSampleQuality,
  dedupeAsks,
  evaluateResumeRubricDeterministically,
  groundedSectionOf,
  ungroundedClaims,
  validateJdSample,
  type LlmClient,
} from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

let store: SqliteCoreStore;
beforeEach(() => { store = new SqliteCoreStore(":memory:"); });
afterEach(() => { store.close(); });

function appWith(llm: LlmClient | null) {
  const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => llm });
  const post = async (name: string, body: unknown, actor = "你") => {
    const res = await app.request(`/api/tools/${name}`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-offeru-actor": encodeURIComponent(actor) }, body: JSON.stringify(body),
    });
    return { status: res.status, ...((await res.json()) as Record<string, any>) } as Record<string, any>;
  };
  return post;
}

// ---------- 已知问题 #1：拔高与人数 ----------
describe("fact guard: leadership and headcount", () => {
  const evidence = "校内任 33 人院级组织总部长，维系与数十名合作部门的任务沟通\n深度定制 Agent Harness 包含 Loop 控制、Memory 管理与 Sub Agent 上下文隔离\n开展十余场政企赋能培训";
  it("flags 管理 + team / headcount the profile does not have", () => {
    expect(ungroundedClaims("也管理过 8 人的产品小组", evidence).inflated).toContain("管理团队");
    expect(ungroundedClaims("我管理过一个小组", evidence).inflated).toContain("管理团队");
    expect(ungroundedClaims("管理 33 人团队", evidence).inflated).toContain("管理团队");
  });
  it("reads Chinese-numeral headcounts as numbers", () => {
    expect(ungroundedClaims("带领三人小组完成交付", evidence).metrics).toEqual(["三人"]);
    expect(ungroundedClaims("组织三十三人的院级组织", evidence).metrics).toEqual([]);
  });
  it("keeps honest wording clean", () => {
    expect(ungroundedClaims("负责 Memory 管理与 Sub Agent 上下文隔离", evidence)).toEqual({ metrics: [], inflated: [] });
    expect(ungroundedClaims("作为一名产品经理，开展十余场政企赋能培训", evidence)).toEqual({ metrics: [], inflated: [] });
  });
});

describe("evaluate_jobs guards reasons and the report, and says why", () => {
  const reply = JSON.stringify({
    breakdown: { hard: 20, core: 20, evidence: 10, industry: 10, expression: 5 },
    reasons: ["带领 5 名成员团队落地 AI 工具，正对口", "JD 要求 3 年经验，档案不足", "上海方向相符"],
    greeting: "您好，我是张测试，管理过 8 人的产品小组，参与 3 次大促活动执行，希望进一步沟通。",
    markdown: "# 结论\n可以投。 [inference S2]\n- 主导过 8 人团队的 AI 工具落地。 [inference S2]\n- 参与 3 次大促活动执行。 [inference S2]",
  });
  it("blocks the invented reason, flags the report line, and returns the checks", async () => {
    const llm: LlmClient = { local: false, async chat(messages) { return messages[0].content.startsWith("你是岗位信息整理助手") ? "{}" : reply; } };
    const post = appWith(llm);
    await post("save", { type: "profile", data: { name: "张测试" } });
    await post("save", { type: "memory", data: { kind: "experience", title: "某电商 · 运营实习生", body: "参与 3 次大促活动执行", mode: "实习" } });
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理", jd: "要求 3 年以上相关经验" } })).record;
    const out = await post("evaluate_jobs", { ids: [job.id] }, "hark-eval");
    const item = out.items[0];
    expect(item.reasons.join("|")).not.toContain("带领 5 名");
    expect(item.reasons[1]).toContain("3 年"); // JD 里的数字可以出现在理由里
    expect(item.greeting).toBe("");
    expect((item.checks ?? []).join("\n")).toContain("打招呼语没写入");
    expect((item.checks ?? []).join("\n")).toContain("理由");
    const got = await post("get", { type: "job", id: job.id });
    expect(got.record.reasons.join("|")).not.toContain("带领 5 名");
    const report = String(got.docs.find((d: any) => d.kind === "evaluation").body);
    expect(report).toContain("8 人");
    expect(report).toMatch(/报告里.*没有出处/);
  });
});

// ---------- 已知问题 #2 ----------
describe("save brief", () => {
  it("says fields go inside data", () => {
    expect(TOOL_BRIEFS.save).toMatch(/data/);
  });
});

// ---------- 已知问题 #3 ----------
describe("multi-city tags", () => {
  it("tags every city, not only the first", () => {
    const tags = autoTags({ city: "北京、上海、深圳、杭州", tags: ["产品", "大厂"], posting: { hire_type: "社招" } });
    for (const city of ["北京", "上海", "深圳", "杭州"]) expect(tags).toContain(city);
    expect(tags).toContain("产品");
  });
});

// ---------- 已知问题 #4 ----------
describe("prepare_interview reads the target job", () => {
  it("uses the JD and the evaluation, and picks job-relevant intro points", async () => {
    const post = appWith(null);
    for (const m of [
      { kind: "skill", title: "创作者能力", body: "爆款逆向拆解与多模态生产 SOP" },
      { kind: "skill", title: "沟通能力", body: "项目管理与跨部门资源调度" },
      { kind: "skill", title: "评测能力", body: "垂直 Benchmark、分域 Rubric" },
      { kind: "skill", title: "英语", body: "CET-6 532 分" },
      { kind: "experience", title: "某中心 · AI 产品", body: "沉淀三套 SOP，结合自研 AgentOS 推动自动化流程，交付周期 60 天压缩至 4 天", mode: "全职" },
    ]) await post("save", { type: "memory", data: m });
    const job = (await post("save", { type: "job", data: {
      company: "米哈游", title: "AI应用产品经理",
      jd: "职位描述\n1、负责AI 应用的产品规划、设计与落地（效率工具、智能助手、自动化流程等）；\n职位要求\n1、能把一个好用的 Prompt / Workflow 升级为一个可用的产品。",
    } })).record;
    await post("save", { type: "doc", data: { kind: "evaluation", job_id: job.id, title: "岗位评估", body: "# 结论\nx\n## 面试准备\n摘要\n- 讲一个把 Workflow 做成产品的案例 → SOP + AgentOS [inference S2]\n## 反问\n摘要\n- 目前主要服务哪些内部团队？ [inference]" } });
    const plan = await buildInterviewPrepPlan(store, job.id) as any;
    expect(plan.focus_areas.some((a: any) => a.source === "jd" && a.area.includes("Workflow"))).toBe(true);
    expect(plan.likely_questions.join("\n")).toContain("把 Workflow 做成产品");
    expect(plan.candidate_questions.join("\n")).toContain("主要服务哪些内部团队");
    expect(plan.self_intro_points[0]).toContain("AgentOS");
    expect(String(plan.next)).toContain("save");
  });
});

// ---------- 已知问题 #5 ----------
describe("role intelligence comparables", () => {
  const target = { title: "AI应用产品经理", jd: "负责AI 应用的产品规划、设计与落地，把 AI 嵌入日常工作流" };
  it("does not read 解决方案架构师 as +2, and drops a different function", () => {
    expect(classifyBenchmarkTier("腾讯 · 腾讯云-MaaS产品解决方案架构师", "理解客户大模型相关的业务场景")).toBe("peer");
    const s = validateJdSample({
      sample_id: "S2", label: "本地对照岗位 #19 腾讯 · 腾讯云-MaaS产品解决方案架构师", kind: "local_peer_jd", tierHint: "peer",
      targetTitle: target.title, targetJd: target.jd, text: "岗位职责 1.理解客户大模型相关的业务场景、为客户设计从工程架构到模型能力的完整解决方案，并协助客户测试、迁移；2.与客户、销售、产研团队紧密配合。岗位要求 本科以上学历，2年以上解决方案经验",
      sourceVerified: true, fetchedFullPage: true,
    });
    expect(s.excluded_reason ?? "").toContain("职能");
  });
  it("caps confidence when every comparable is the user's own saved job", () => {
    const mk = (id: string, label: string, tier: "peer" | "+1" | "+2") => ({ sample_id: id, label, kind: "local_peer_jd" as const, tier, source_verified: true, full_jd_fetched: true, expired: false, role_relevance_score: 1, excerpt: "x" });
    const { confidence, quality } = computeSampleQuality([
      { ...mk("S1", "目标", "peer"), kind: "target_jd" as const, tier: "target" as const },
      mk("S2", "a", "peer"), mk("S3", "b", "peer"), mk("S4", "c", "+1"), mk("S5", "d", "peer"),
    ], { webSearchUsed: false, backfillRounds: 0 });
    expect(confidence).not.toBe("high");
    expect(quality.confidence_reasons.join("")).toContain("收藏");
  });
});

// ---------- 冷启动摩擦 ----------
describe("cold-start friction", () => {
  it("tailor_resume without a master resume points to tailor_resume_grounded", async () => {
    const llm: LlmClient = { local: false, async chat() { return "{}"; } };
    const post = appWith(llm);
    await post("save", { type: "memory", data: { kind: "experience", title: "A · B", body: "做了 X", mode: "全职" } });
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理", jd: "负责 AI 应用" } })).record;
    const out = await post("tailor_resume", { job_id: job.id }, "hark-eval");
    expect(String(out.detail ?? out.error)).toContain("tailor_resume_grounded");
  });

  it("a full-time-looking job with no mode is not filed under 实习经历", () => {
    const edu = [{ id: 1, kind: "education", title: "华南师范大学", end: "2025-07", confirmed: true }];
    expect(groundedSectionOf({ id: 2, kind: "experience", title: "某中心 · AI 产品", start: "2025-07", end: "至今", mode: "" } as never, edu as never)).toBe("work");
    expect(groundedSectionOf({ id: 3, kind: "experience", title: "某公司 · 实习", start: "2024-03", end: "2024-06", mode: "" } as never, edu as never)).toBe("internship");
    expect(groundedSectionOf({ id: 4, kind: "experience", title: "某公司", start: "2026-01", mode: "实习" } as never, edu as never)).toBe("internship");
  });

  it("drops near-duplicate follow-up questions", () => {
    expect(dedupeAsks([
      "如果你在自己团队内部推过某个 AI 工具或流程，它被多少同事日常使用、用了多久？",
      "十余场培训之后有结果吗？",
      "如果你在自己团队内部推过某个 AI 工具或流程，它被多少同事日常使用？",
    ])).toHaveLength(2);
  });

  it("rubric matches long role-intelligence phrases by their parts", () => {
    const mapping = [{ requirement: "x", quadrant: "full_match" as const, matched_memory_ids: [1], authentic_phrasing: "", scoped_bullet: "" }];
    const r = evaluateResumeRubricDeterministically(
      ["沉淀三套 SOP，结合自研 AgentOS 推动内容生产自动化，交付周期从 60 天压缩至 4 天"], mapping as never, new Set([1]),
      ["AI 应用 0→1 落地与产品化", "把零散 Prompt/Workflow 沉淀为可复制内部能力", "自动化流程"],
    );
    expect(r.dimensions.find((d) => d.dimension === "岗位垂直匹配度")!.rationale).not.toContain("命中 0 项");
  });

  it("overview does not say 先建档案 when the profile has confirmed experience", async () => {
    const post = appWith(null);
    await post("save", { type: "memory", data: { kind: "experience", title: "A · B", body: "做了 X", mode: "全职" } });
    const view = await post("overview", {});
    expect(view.next_step.title).not.toBe("先建档案");
    expect(view.next_step.title).toContain("姓名");
  });

  it("warns when an agent marks a job applied, and when experience has no mode", async () => {
    const post = appWith(null);
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理" } })).record;
    // 2026-12-09 决策：Agent 改成「已投递」不直接生效，返回需用户确认并把投递交还给用户本人
    const agent = await post("save", { type: "job", id: job.id, data: { status: "applied" } }, "agent");
    expect(agent.status).toBe("needs_confirmation");
    expect(agent.record.status).toBe("saved");
    expect(String(agent.message)).toContain("用户本人");
    // 用户明确说自己投了：照常记已投递，并保留 saveWarning 的提醒
    const said = await post("save", { type: "job", id: job.id, data: { status: "applied" }, user_said: "我已经投了" }, "agent");
    expect(said.record.status).toBe("applied");
    expect(String(said.warning)).toContain("用户本人");
    const user = await post("save", { type: "job", id: job.id, data: { status: "test" } });
    expect(user.warning).toBeUndefined();
    const mem = await post("save", { type: "memory", data: { kind: "experience", title: "带过一个 3 人的小项目", body: "待补", quote: "对了我还带过一个 3 人的小项目" } }, "agent");
    expect(String(mem.warning)).toContain("mode");
  });

  it("add_job with a JD already saved under the same link skips the model round", async () => {
    let calls = 0;
    const llm: LlmClient = { local: false, async chat() { calls += 1; return "{}"; } };
    const post = appWith(llm);
    const jd = "职位描述\n1、负责AI 应用的产品规划、设计与落地；\n职位要求\n1、具备产品思维。";
    const job = (await post("save", { type: "job", data: { company: "米哈游", title: "AI应用产品经理", url: "https://jobs.mihoyo.com/#/position/7783", jd, posting: { essence: "x" } } })).record;
    const out = await post("add_job", { text: jd, source_url: "https://jobs.mihoyo.com/#/position/7783" }, "agent");
    expect(calls).toBe(0);
    expect(out.existed).toBe(true);
    expect(out.record.id).toBe(job.id);
    expect(String(out.warning)).toContain(`#${job.id}`);
  });

  it("draft_email builds on the saved greeting and lists the missing name", async () => {
    const post = appWith(null);
    const job = (await post("save", { type: "job", data: {
      company: "米哈游", title: "AI应用产品经理", notes: "HR 邮箱：hr@example.com",
      greeting: "您好，我是华南师范大学软件工程本科毕业生，沉淀三套 SOP 把交付从 60 天压缩到 4 天。希望进一步沟通。",
    } })).record;
    const out = await post("draft_email", { job_id: job.id }, "agent");
    expect(out.body).toContain("三套 SOP");
    expect(out.body).not.toContain("（姓名）");
    expect(out.missing.join("\n")).toContain("姓名");
  });
});

// ---------- Skill 文字：冷启动 Agent 卡住的地方 ----------
describe("Skill covers the cold-start gaps", () => {
  const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
  it("explains the source-run command, the data dir and reinstalling after an update", () => {
    expect(skill).toMatch(/--data-dir/);
    expect(skill).toMatch(/database/); // doctor 输出的数据库路径要和工作台一致
    expect(skill).toMatch(/ERR_MODULE_NOT_FOUND/);
  });
  it("says which resume tool to use when there is no master resume", () => {
    expect(skill).toMatch(/没有主简历[^\n]*tailor_resume_grounded/);
  });
  it("covers a vague goal, interview docs, the applied status and evaluation checks", () => {
    expect(skill).toContain("triage_jobs");
    expect(skill).toMatch(/prepare_interview[^\n]*kind=note/);
    expect(skill).toMatch(/用户本人[^\n]*已投递|已投递[^\n]*用户本人/);
    expect(skill).toMatch(/evaluate_jobs[^\n]*checks/);
  });
  it("tells the Agent what to ask when the user mentions an experience without details", () => {
    expect(skill).toMatch(/没给细节/);
  });
});
