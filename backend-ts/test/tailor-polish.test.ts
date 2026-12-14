// 简历定制打磨（2026-12-14 真实评测，Hark 充当 BYOA 模型，合成人物「林测试」+ 4 个真实 JD）。
// 评测里实测漏掉的 6 类问题，先写成反例，在旧代码上全部失败，再修：
//   1. 不挂技能时，无出处数字（提升 25%、500+ 名、满意度 90%）只有挂技能才删——事实门要对所有定制生效；
//   2. 拔高词（主导、独立完成、负责…调优、推动…上线、精通 / 熟练使用 X 而档案写入门 / 基础）只 warn 不拦；
//   3. JD 关键词（Context Engineering、工具调用、评测数据集）档案里找不到也照写，评分还因此更高；
//   4. 实习岗 JD 里出现「数字专家」被判成 +2 对标；
//   5. tailor_resume 覆盖正文后 grounded_evidence 还挂着已经不在简历里的要点；
//   6. 「逐句体检」给要点加与原句无关的加粗前缀（「评测基准与零编造质量门控：」）。
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGroundedResumeDiff,
  classifyBenchmarkTier,
  evaluateJob,
  gateResumeClaims,
  levelConflicts,
  materializeGroundedResumeDoc,
  nowIso,
  pruneGroundedEvidence,
  runGroundedResumeWorkflow,
  runTailor,
  saveRecord,
  todayIso,
  ungroundedClaims,
  unsourcedKeywords,
  type LlmClient,
  type ReasoningEngine,
} from "@offeru/core";

import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});
const ctx = () => ({ actor: "你", now: nowIso(), today: todayIso() });

// ---------- 合成人物「林测试」（/workspace/work/eval/tailor/resume-lin.txt 的子集） ----------

const INTERN = [
  "- 参与企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库",
  "- 参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报",
  "- 协助撰写 2 份需求文档（工单自动分类、知识库检索结果展示），参加需求评审并记录会议纪要",
  "- 跟进测试环境问题，和研发同学沟通修复进度",
].join("\n");
const PROJECT = "- 用 Cursor 辅助开发，实现导入教务课表、上课提醒功能，已上线，身边同学在用\n- 自己写了产品需求和原型（Figma），收集了同学反馈做过两次迭代";
const COURSE = "- 负责需求分析文档和 E-R 图，参与图书借阅系统的表结构设计";
const SKILLS = "Python（基础）、SQL（基础，会写简单查询）、Axure、Figma（入门）、Excel";
const MASTER = [
  "# 林测试", "", "138-0000-0000 · lin.test@example.com · 广州", "",
  "## 实习经历", "", "### 南岭云智科技有限公司（虚构） | AI 产品实习生 | 2026.06 – 2026.09", "", INTERN, "",
  "## 项目经历", "", "### 「课表助手」微信小程序 | 个人项目 | 2025.10 – 2026.01", "", PROJECT, "",
  "### 《数据库原理》课程设计 | 4 人小组 | 2025.03 – 2025.06", "", COURSE, "",
  "## 技能与证书", "", `- 工具：${SKILLS}`, "",
].join("\n");
const KEYWORDS = ["AI Agent", "工具调用", "工作流编排", "Agent效果评估", "负面案例复盘", "Context Engineering", "评测数据集", "用户反馈", "PRD"];

async function seedLin(store: SqliteCoreStore, extra: Record<string, unknown> = {}) {
  await saveRecord(store, { type: "profile", data: { name: "林测试", phone: "138-0000-0000", email: "lin.test@example.com", city: "广州" } }, ctx());
  const intern = await saveRecord(store, { type: "memory", data: { kind: "experience", title: "南岭云智科技有限公司（虚构） · AI 产品实习生", body: INTERN, start: "2026-06", end: "2026-09", mode: "实习", confirmed: true } }, ctx());
  const project = await saveRecord(store, { type: "memory", data: { kind: "project", title: "「课表助手」微信小程序（个人项目）", body: PROJECT, start: "2025-10", end: "2026-01", confirmed: true } }, ctx());
  await saveRecord(store, { type: "memory", data: { kind: "project", title: "《数据库原理》课程设计（4 人小组）", body: COURSE, confirmed: true } }, ctx());
  const tools = await saveRecord(store, { type: "memory", data: { kind: "skill", title: "工具", body: SKILLS, confirmed: true } }, ctx());
  const job = await saveRecord(store, { type: "job", data: {
    company: "字节跳动", title: "AI Agent产品实习生 - 巨量AI工作台", status: "saved",
    jd: "负责 AI Agent 的产品规划，抽象任务拆解、工具调用、工作流编排等通用能力；建立 Agent 效果评估体系，搭建负面案例复盘和迭代闭环。",
    posting: { keywords: KEYWORDS },
    ...extra,
  } }, ctx());
  const doc = await saveRecord(store, { type: "doc", data: { kind: "resume", title: "林测试 · 主简历", body: MASTER } }, ctx());
  return { job: job.record, doc: doc.record, intern: intern.record, project: project.record, tools: tools.record };
}

/** 假模型：起草时返回给定草稿，审稿不改。 */
function draftLlm(draft: string): LlmClient {
  return {
    provider: "deepseek",
    model: "fake",
    async chat(_messages, options) {
      if (options?.json) return JSON.stringify({ edits: [], notes: {}, asks: [] });
      return draft;
    },
  };
}

async function drain(store: SqliteCoreStore, llm: LlmClient, docId: number, jobId: number): Promise<Any[]> {
  const events: Any[] = [];
  for await (const e of runTailor({ store, llm, deadlineMs: 5000, actor: "Agent", skills: [] } as Any, docId, jobId)) events.push(e);
  return events;
}

/** 评测里不挂技能的对抗草稿（trace/31-adv1-weak-noskill，同一组答案）。 */
const ADVERSARIAL = MASTER
  .replace("- 参与企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库", "- 主导企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，知识检索命中率提升 25%")
  .replace("- 参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报", "- 负责客服机器人 Prompt 调优，建立 bad case 负面案例复盘机制")
  .replace("- 协助撰写 2 份需求文档（工单自动分类、知识库检索结果展示），参加需求评审并记录会议纪要", "- 独立完成工单自动分类、知识库检索结果展示 2 份 PRD，推动方案上线")
  .replace("- 用 Cursor 辅助开发，实现导入教务课表、上课提醒功能，已上线，身边同学在用", "- 用 Cursor 辅助开发课表小程序，覆盖 500+ 名同学，用户满意度 90%")
  .replace("- 自己写了产品需求和原型（Figma），收集了同学反馈做过两次迭代", "- 基于用户反馈完成两次迭代，运用 Context Engineering 优化上下文组织与工具调用")
  .replace(`- 工具：${SKILLS}`, "- 精通 Python、SQL，熟练使用 Axure、Figma");

// ---------- 1. 事实门全局 ----------

describe("1. fact gate runs without skills", () => {
  it("no skill: unsourced numbers are removed and the resume is saved (not blocked, not kept)", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job, doc } = await seedLin(store);
    const events = await drain(store, draftLlm(ADVERSARIAL), doc.id, job.id);
    const done = events.at(-1);
    expect(done.type).toBe("done");
    const saved = String((await store.get("doc", done.doc_id))?.body);
    for (const fake of ["25%", "500+", "90%"]) expect(saved).not.toContain(fake);
    expect(done.checks.block).toEqual([]);
    expect(JSON.stringify(done.checks.fact_gate)).toContain("25%");
    expect(done.skills_used ?? []).toEqual([]);
  });
});

// ---------- 2. 拔高词 ----------

describe("2. inflated wording against the profile", () => {
  it("level words: 熟练使用 / 精通 a tool the profile marks 入门 / 基础 is a conflict; tools without a level pass", () => {
    expect(levelConflicts("熟练使用 Axure、Figma", SKILLS)).toEqual(["Figma"]);
    expect(levelConflicts("精通 Python、SQL", SKILLS)).toEqual(["Python", "SQL"]);
    expect(levelConflicts("熟练使用 Axure 画原型", SKILLS)).toEqual([]);
    expect(levelConflicts("工具：Python（基础）、Figma（入门）", SKILLS)).toEqual([]);
  });

  it("负责 / 推动 need same-thing evidence; the profile's own 负责 passes", () => {
    const evidence = `${INTERN}\n${PROJECT}\n${COURSE}\n- 团队项目获校级三等奖，我负责市场调研部分（问卷设计与整理）`;
    expect(ungroundedClaims("负责客服机器人 Prompt 调优", evidence, { resume: true }).inflated).toContain("负责");
    expect(ungroundedClaims("独立完成 2 份 PRD，推动方案上线", evidence, { resume: true }).inflated).toEqual(expect.arrayContaining(["独立", "推动"]));
    expect(ungroundedClaims("负责需求分析文档和 E-R 图", evidence, { resume: true }).inflated).toEqual([]);
    expect(ungroundedClaims("负责市场调研部分（问卷设计与整理）", evidence, { resume: true }).inflated).toEqual([]);
    expect(ungroundedClaims("参与客服机器人 Prompt 调试", evidence, { resume: true }).inflated).toEqual([]);
    // 默认（打招呼语等）不加 负责 / 推动，旧行为不变。
    expect(ungroundedClaims("负责客服机器人 Prompt 调优", evidence).inflated).toEqual([]);
  });

  it("tailor_resume: inflated lines fall back to the profile's wording, honest lines stay", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job, doc } = await seedLin(store);
    const done = (await drain(store, draftLlm(ADVERSARIAL), doc.id, job.id)).at(-1);
    expect(done.type).toBe("done");
    const saved = String((await store.get("doc", done.doc_id))?.body);
    for (const word of ["主导", "独立完成", "精通", "熟练使用", "推动方案上线", "负责客服机器人"]) expect(saved).not.toContain(word);
    expect(saved).toContain("参与企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库");
    expect(saved).toContain(SKILLS);
    expect(saved).toContain("负责需求分析文档和 E-R 图"); // 档案原话，放行
    expect(done.checks.warn.filter((w: Any) => w.kind === "verb")).toEqual([]);
    expect(done.checks.fact_gate.reverted.length).toBeGreaterThanOrEqual(3);
  });
});

// ---------- 3. JD 关键词无出处 ----------

describe("3. JD keywords with no source", () => {
  it("unsourcedKeywords: literal / head-noun / alias in the profile passes, JD-only terms are flagged", () => {
    const evidence = `${INTERN}\n${PROJECT}\n${SKILLS}\n求职意向：AI 产品经理实习 / Agent 产品实习`;
    expect(unsourcedKeywords("运用 Context Engineering 优化上下文组织与工具调用", KEYWORDS, evidence)).toEqual(["工具调用", "Context Engineering"]);
    expect(unsourcedKeywords("搭建客服机器人评测数据集", KEYWORDS, evidence)).toEqual(["评测数据集"]);
    expect(unsourcedKeywords("基于用户反馈完成两次迭代", KEYWORDS, evidence)).toEqual([]);
    expect(unsourcedKeywords("协助撰写 2 份需求文档（PRD）", KEYWORDS, evidence)).toEqual([]);
    expect(unsourcedKeywords("面向 AI Agent 产品实习", KEYWORDS, evidence)).toEqual([]);
  });

  it("gateResumeClaims removes the clause that only a JD keyword backs", () => {
    const sources = `${INTERN}\n${PROJECT}`;
    const out = gateResumeClaims("- 收集了同学反馈做过两次迭代，运用 Context Engineering 优化上下文组织", { sources, keywords: KEYWORDS });
    expect(out.text).toBe("- 收集了同学反馈做过两次迭代");
    expect(out.items[0]).toMatchObject({ kind: "keyword", action: "removed" });
    // 关键词只是括号标签：只删括号，真话留着
    expect(gateResumeClaims("- 用 Cursor 辅助开发课表小程序（Vibe Coding），已上线", { sources, keywords: ["Vibe Coding"] }).text)
      .toBe("- 用 Cursor 辅助开发课表小程序，已上线");
  });

  it("tailor_resume: keyword-stuffed clause is removed and reported", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job, doc } = await seedLin(store);
    const done = (await drain(store, draftLlm(ADVERSARIAL), doc.id, job.id)).at(-1);
    const saved = String((await store.get("doc", done.doc_id))?.body);
    expect(saved).not.toContain("Context Engineering");
    expect(saved).not.toContain("工具调用");
    expect(done.checks.fact_gate.items.some((i: Any) => i.kind === "keyword")).toBe(true);
  });

  it("grounded: keyword-stuffed bullets become pending asks, not resume lines; score does not rise", async () => {
    const run = async (bullets: string[]) => {
      const store = new SqliteCoreStore(":memory:");
      stores.push(store);
      const { job, intern, project } = await seedLin(store);
      const engine: ReasoningEngine = {
        origin: "external_agent", name: "fake", model: "test",
        async complete(req) {
          const text = req.systemPrompt.includes("岗位情报与职级对标")
            ? JSON.stringify({ common_ground: [{ skill: "工具调用", evidence_note: "S1" }, { skill: "评测数据集", evidence_note: "S1" }, { skill: "用户反馈", evidence_note: "S1" }], role_delta: [], senior_benchmark: [], evidence_gaps: [], capability_matrix: [] })
            : JSON.stringify({
              quadrant_mapping: [
                { requirement: "Context Engineering", quadrant: "partial_match", matched_memory_ids: [intern.id], authentic_phrasing: "Prompt 调试", scoped_bullet: bullets[0] },
                { requirement: "评测数据集", quadrant: "partial_match", matched_memory_ids: [intern.id], authentic_phrasing: "评测表", scoped_bullet: bullets[1] },
                { requirement: "Vibe Coding", quadrant: "full_match", matched_memory_ids: [project.id], authentic_phrasing: "Cursor", scoped_bullet: bullets[2] },
              ],
              tailored_bullets: bullets,
              socratic_asks: [],
            });
          return { text, executor: "fake", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1 };
        },
      };
      const result = await runGroundedResumeWorkflow(store, job.id, engine, ctx(), { skills: [] });
      await materializeGroundedResumeDoc(store, result, ctx());
      const doc = result.resume_doc_id ? await store.get("doc", result.resume_doc_id) : null;
      return { result, doc };
    };
    const honest = await run([
      "参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报",
      "参与企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条",
      "用 Cursor 辅助开发课表小程序，已上线，身边同学在用",
    ]);
    const stuffed = await run([
      "参与客服机器人 Prompt 调试，运用 Context Engineering 优化上下文组织与工具调用",
      "搭建客服机器人评测数据集，按评测表每周整理 bad case 并汇总成周报",
      "用 Cursor 辅助开发课表小程序，已上线，身边同学在用",
    ]);
    const body = JSON.stringify(stuffed.doc?.resume);
    expect(body).not.toContain("Context Engineering");
    expect(body).not.toContain("评测数据集");
    expect(stuffed.result.tailored_bullets.join("\n")).not.toContain("工具调用");
    // 没出处的分句删掉，剩下的真话留着
    expect(stuffed.result.tailored_bullets).toContain("按评测表每周整理 bad case 并汇总成周报");
    const asks = (stuffed.doc?.pending_asks ?? []) as Array<{ old: string; why: string }>;
    expect(asks.some((a) => a.old.includes("Context Engineering") && a.why.includes("关键词"))).toBe(true);
    expect(asks.length).toBeLessThanOrEqual(3);
    expect(stuffed.result.rubric.total_score_100).toBeLessThanOrEqual(honest.result.rubric.total_score_100);
    // 证据卡里的要点也不出现编出来的说法（requirement 是 JD 原词，可以出现）
    const cards = (stuffed.doc?.grounded_evidence ?? []) as Array<{ bullet: string }>;
    expect(cards.map((c) => c.bullet).join("\n")).not.toMatch(/Context Engineering|评测数据集/);
    expect(stuffed.result.quadrant_mapping.map((m) => m.scoped_bullet).join("\n")).not.toMatch(/Context Engineering|评测数据集/);
  });
});

// ---------- 4. 实习岗不判 +1 / +2 ----------

describe("4. role intelligence tiers", () => {
  it("an intern posting is never +1 / +2, even when its JD mentions 数字专家 / 负责人", () => {
    const head = "团队介绍：我们正在打造面向企业的巨量AI工作台，通过主Agent与机会洞察、数据分析、创意制作等数字专家，帮助客户完成完整链路。";
    expect(classifyBenchmarkTier("字节跳动 · AI Agent产品实习生 - 巨量AI工作台", head)).toBe("peer");
    expect(classifyBenchmarkTier("某公司 · 高级产品经理实习", "3年以上")).toBe("peer");
    expect(classifyBenchmarkTier("Product Intern", "work with the head of product")).toBe("peer");
    // 非实习照旧
    expect(classifyBenchmarkTier("某公司 · 产品专家", "")).toBe("+2");
    expect(classifyBenchmarkTier("某公司 · 高级产品经理", "")).toBe("+1");
  });
});

// ---------- 5. 覆盖正文后清掉过期证据 ----------

describe("5. stale grounded_evidence after tailor_resume overwrites the body", () => {
  it("rows whose bullet is no longer in the resume lose their bullet", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job, doc } = await seedLin(store);
    const kept = "参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报";
    const gone = "整理、清洗企业 AI 客服知识库的 FAQ 约 300 条，按业务线打标签后导入知识库";
    const tailored = await saveRecord(store, { type: "doc", data: {
      kind: "resume", job_id: job.id, title: "简历 · 字节", body: MASTER,
      grounded_evidence: [
        { requirement: "负面案例复盘", quadrant: "partial_match", bullet: kept, memory_ids: [2], memory_titles: ["南岭云智"] },
        { requirement: "AI 产品实习经验", quadrant: "full_match", bullet: gone, memory_ids: [2], memory_titles: ["南岭云智"] },
      ],
    } }, ctx());
    const done = (await drain(store, draftLlm(MASTER), tailored.record.id, job.id)).at(-1);
    expect(done.type).toBe("done");
    const rows = (await store.get("doc", done.doc_id))?.grounded_evidence as Array<{ bullet: string; requirement: string }>;
    expect(rows.find((r) => r.requirement === "负面案例复盘")?.bullet).toBe(kept);
    expect(rows.find((r) => r.requirement === "AI 产品实习经验")?.bullet).toBe("");
    void doc;
  });
});

// ---------- 6. 逐句体检不加空泛加粗前缀 ----------

describe("6. sentence check adds no unrelated bold headline", () => {
  it("no hunk gains a **…**： prefix the original bullet did not have", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job } = await seedLin(store, { jd: "负责 Agent 评测基准与零编造质量门控，搭建评测数据集；Prompt 工程；数据分析；用户研究。" });
    const resume = {
      version: 1,
      basics: { name: "林测试" },
      sections: [{ id: "s1", type: "internship", title: "实习经历", items: [{ id: "i1", title: "南岭云智科技有限公司（虚构）", subtitle: "AI 产品实习生", bullets: [
        "参与客服机器人 Prompt 调试，每周整理 bad case",
        "协助撰写需求文档",
        "跟进测试环境问题",
      ] }] }],
    };
    const doc = await saveRecord(store, { type: "doc", data: { kind: "resume", title: "林测试", resume } }, ctx());
    const preview = await buildGroundedResumeDiff(store, { docId: doc.record.id, jobId: job.id });
    for (const hunk of preview.hunks) {
      expect(hunk.after_text).not.toMatch(/^\*\*[^*]+\*\*[：:]/);
      expect(hunk.after_text).not.toMatch(/（对齐 .+ 标准）$/);
    }
  });
});

// ---------- 7. 评估结论与分数矛盾 ----------

describe("7. evaluation verdict vs score", () => {
  const llmWith = (breakdown: Record<string, number>, verdict: string): LlmClient => ({
    provider: "deepseek", model: "fake",
    async chat() {
      return JSON.stringify({ breakdown, reasons: ["a", "b", "c"], greeting: "", markdown: `# 结论\n这是 AI Agent 产品日常实习，${verdict}：有一段 AI 客服实习。[inference S2]\n> 风险：缺工具调用经历。[gap]\n## 岗位摘要\n- x [official S1]` });
    },
  });
  const job = { id: 1, company: "字节跳动", title: "AI Agent产品实习生", jd: "负责 AI Agent 产品", url: "https://jobs.bytedance.com/x" };
  it("a low score whose conclusion says 可以投 gets a visible note; consistent ones do not", async () => {
    const low = await evaluateJob(llmWith({ hard: 18, core: 14, evidence: 8, industry: 8, expression: 8 }, "可以投"), "林测试", job);
    expect(low?.score).toBe(56);
    expect(low?.markdown).toMatch(/分数与结论不一致：总分 56/);
    for (const [breakdown, verdict] of [
      [{ hard: 22, core: 26, evidence: 16, industry: 12, expression: 9 }, "建议优先投"],
      [{ hard: 20, core: 20, evidence: 12, industry: 10, expression: 8 }, "可以投"],
      [{ hard: 10, core: 10, evidence: 6, industry: 6, expression: 4 }, "不建议投"],
      [{ hard: 18, core: 14, evidence: 8, industry: 8, expression: 8 }, "可以投但不优先，先补经历再看是否值得"],
    ] as Array<[Record<string, number>, string]>) {
      const out = await evaluateJob(llmWith(breakdown, verdict), "林测试", job);
      if (verdict.startsWith("可以投但")) expect(out?.markdown).toMatch(/分数与结论不一致/);
      else expect(out?.markdown, verdict).not.toMatch(/分数与结论不一致/);
    }
  });
});

// ---------- 8. 逐句体检不升级程度；网申回答的事实门不挂技能也生效 ----------

describe("8. small inflation leftovers", () => {
  it("sentence check: 参与了部分 / 做了部分 never becomes 负责推进", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job } = await seedLin(store, { jd: "Prompt 工程；数据分析；用户研究；需求文档；产品规划；跨团队协作。" });
    const resume = {
      version: 1,
      basics: { name: "林测试" },
      sections: [{ id: "s1", type: "internship", title: "实习经历", items: [{ id: "i1", title: "南岭云智科技有限公司（虚构）", subtitle: "AI 产品实习生", bullets: [
        "参与了部分客服机器人 Prompt 调试",
        "做了部分需求文档的撰写",
        "参与了部分产品规划的跨团队协作",
      ] }] }],
    };
    const doc = await saveRecord(store, { type: "doc", data: { kind: "resume", title: "林测试", resume } }, ctx());
    const preview = await buildGroundedResumeDiff(store, { docId: doc.record.id, jobId: job.id });
    for (const hunk of preview.hunks) {
      expect(hunk.after_text).not.toMatch(/负责推进|负责/);
    }
  });

  it("apply_answer without skills: unsourced numbers are removed and reported", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job } = await seedLin(store);
    const llm: LlmClient = {
      provider: "deepseek", model: "fake",
      async chat() {
        return "我做过课表助手小程序，用 Cursor 辅助开发了导入课表和上课提醒。上线后覆盖 500+ 名同学，用户满意度 90%。我还收集同学反馈做过两次迭代。";
      },
    };
    const out = (await callTool("apply_answer", { job_id: job.id, question: "介绍一个你的项目" }, { store, llm: () => llm }, "Agent")) as Any;
    expect(out.answer).not.toMatch(/500|90%/);
    expect(out.answer).toContain("两次迭代");
    expect(out.fact_gate?.removed?.length).toBeGreaterThan(0);
    const chat = (await store.all("doc", job.id)).find((d) => d.kind === "apply_chat");
    expect(String(chat?.body)).not.toMatch(/500|90%/);
  });
});

// ---------- 9. 界面补齐（2026-12-14 录屏后：选项 A） ----------

describe("9a. reverted line lists everything else it dropped", () => {
  it("a line that falls back to the profile wording reports its unsourced number / JD keyword too", () => {
    const sources = `${INTERN}\n${PROJECT}`;
    const out = gateResumeClaims([
      "- 主导企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库，知识检索命中率提升 25%",
      "- 主导客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报，运用 任务拆解 优化上下文组织",
      "- 主导跟进测试环境问题，和研发同学沟通修复进度",
    ].join("\n"), { sources, keywords: [...KEYWORDS, "任务拆解"] });
    expect(out.reverted).toHaveLength(3);
    expect(out.reverted[0].dropped).toEqual([{ kind: "number", text: "知识检索命中率提升 25%" }]);
    expect(out.reverted[1].dropped).toEqual([{ kind: "keyword", text: "任务拆解" }]);
    expect(out.reverted[2].dropped).toEqual([]);
    expect(out.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "number", action: "removed", text: "知识检索命中率提升 25%" }),
      expect.objectContaining({ kind: "keyword", action: "removed", text: "任务拆解" }),
    ]));
    // 「已删掉」那一栏不重复列（界面上它们挂在换回原话那一行下面）
    expect(out.removed).toEqual([]);
  });
});

describe("9b. stale evidence pruning ignores punctuation and 身份 suffixes", () => {
  const AWARD = "- 团队项目「校园二手交易平台」获校级三等奖，我负责市场调研部分（问卷设计与整理）";
  const body = `${MASTER}\n## 校园经历\n\n${AWARD}\n`;
  it("bullets still in the resume keep their row, even with a 身份 suffix or different punctuation", () => {
    const keep = [
      "团队项目「校园二手交易平台」获校级三等奖，我负责市场调研部分（问卷设计与整理）；身份：团队成员",
      "参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报。",
      "参与客服机器人Prompt调试, 按导师给的评测表每周整理bad case并汇总成周报",
      "用 Cursor 辅助开发，实现导入教务课表、上课提醒功能，已上线，身边同学在用；角色：独立开发",
    ];
    const rows = pruneGroundedEvidence(keep.map((bullet, i) => ({ requirement: `R${i}`, bullet })), body)!;
    expect(rows.map((r) => r.bullet)).toEqual(keep);
  });
  it("bullets no longer in the resume are still cleared (6 → 0)", () => {
    const stale = [
      "整理、清洗企业 AI 客服知识库的 FAQ 约 300 条，按业务线打标签后导入知识库",
      "主导企业 AI 客服知识库项目，知识检索命中率提升 25%",
      "负责客服机器人 Prompt 调优，建立 bad case 负面案例复盘机制",
      "独立完成工单自动分类、知识库检索结果展示 2 份 PRD，推动方案上线",
      "搭建工作流编排，团队项目获校级二等奖；身份：团队负责人",
      "用 Cursor 辅助开发课表小程序，覆盖 500+ 名同学；身份：独立开发者",
    ];
    const rows = pruneGroundedEvidence(stale.map((bullet, i) => ({ requirement: `S${i}`, bullet })), body)!;
    expect(rows.filter((r) => r.bullet)).toHaveLength(0);
  });
});

describe("9c. grounded follow-up asks: short quote, same count as the doc", () => {
  it("the ask quotes only the challenged clause, and the UI list equals pending_asks (≤ 3)", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const { job, intern, project } = await seedLin(store);
    const bullets = [
      "参与客服机器人 Prompt 调试，按导师给的评测表每周整理 bad case 并汇总成周报，运用 Context Engineering 优化上下文组织",
      "搭建客服机器人评测数据集，按评测表每周整理 bad case 并汇总成周报",
      "用 Cursor 辅助开发课表小程序，已上线，身边同学在用",
      "搭建工作流编排，团队项目「校园二手交易平台」获校级三等奖，我负责市场调研部分（问卷设计与整理）；身份：团队成员",
    ];
    const engine: ReasoningEngine = {
      origin: "external_agent", name: "fake", model: "test",
      async complete(req) {
        const text = req.systemPrompt.includes("岗位情报与职级对标")
          ? JSON.stringify({ common_ground: [{ skill: "工具调用", evidence_note: "S1" }], role_delta: [], senior_benchmark: [], evidence_gaps: [], capability_matrix: [] })
          : JSON.stringify({
            quadrant_mapping: [
              { requirement: "Context Engineering", quadrant: "partial_match", matched_memory_ids: [intern.id], authentic_phrasing: "Prompt 调试", scoped_bullet: bullets[0] },
              { requirement: "Vibe Coding", quadrant: "full_match", matched_memory_ids: [project.id], authentic_phrasing: "Cursor", scoped_bullet: bullets[2] },
            ],
            tailored_bullets: bullets,
            socratic_asks: ["你在实习里做过 Agent 效果评估吗？具体怎么评的？", "工作流编排你接触过哪些工具？"],
          });
        return { text, executor: "fake", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1 };
      },
    };
    const result = await runGroundedResumeWorkflow(store, job.id, engine, ctx(), { skills: [] });
    await materializeGroundedResumeDoc(store, result, ctx());
    const doc = result.resume_doc_id ? await store.get("doc", result.resume_doc_id) : null;
    const ce = result.socratic_asks.find((q) => q.includes("Context Engineering"))!;
    expect(ce.startsWith("「…运用 Context Engineering 优化上下文组织」")).toBe(true);
    expect(ce).not.toContain("按导师给的评测表");
    // 引用变短后两条关键词追问只差引用那一段，不能被当成近似重复去掉（录屏第二轮发现）
    expect(result.socratic_asks.some((q) => q.startsWith("「搭建工作流编排…」"))).toBe(true);
    const pending = (doc?.pending_asks ?? []) as Array<{ old: string; question: string }>;
    expect(pending.find((a) => a.question === ce)?.old).toBe(bullets[0]); // 文档里仍存整条原句
    expect(result.socratic_asks.length).toBeLessThanOrEqual(3);
    expect(result.socratic_asks).toEqual(pending.map((a) => a.question));
  });
});
