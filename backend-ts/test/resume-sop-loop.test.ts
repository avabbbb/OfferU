// 改简历 SOP 闭环（2026-12-15）：投递记下用的哪版简历（Step 08），面试准备从那份简历里出深挖题（Step 07 / 面试可辩护性）。
import { describe, expect, it } from "vitest";
import {
  buildInterviewPrepPlan,
  exportVaultFromStore,
  importVault,
  resumeProbeQuestions,
  saveRecord,
} from "@offeru/core";
import { MemoryCoreStore } from "@offeru/sync";

let clock = Date.parse("2026-12-15T02:00:00Z");
const me = () => ({ actor: "你", now: new Date((clock += 60_000)).toISOString(), today: "2026-12-15" });
const agent = () => ({ ...me(), actor: "助手" });

const TAILORED = [
  "# 林同学",
  "## 教育经历",
  "### 华东师范大学 | 本科 | 2023 - 2027",
  "## 实习经历",
  "### 某 AI 公司 | Agent 运营实习生 | 2026.03 - 2026.08",
  "- 构建基于 LLM-as-a-Judge 的 Agent 评测体系，Skill 调用成功率提升 30%",
  "- 负责 200+ 条用户反馈的分类与周报",
  "- 主导新手引导改版",
  "- 使用 RAG 搭建内部知识库问答",
  "- 参加部门周会并整理会议纪要",
].join("\n");

async function seed() {
  const store = new MemoryCoreStore();
  const master = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 林同学\n## 实习经历\n### 某 AI 公司 | 实习生 | 2026\n- 整理用户反馈" } }, me())).record;
  const job = (await saveRecord(store, { type: "job", data: { company: "米哈游", title: "Agent 策略运营", jd: "- 熟悉 Agent 评测\n- 有用户运营经验" } }, me())).record;
  const other = (await saveRecord(store, { type: "job", data: { company: "叠纸", title: "AI 产品运营" } }, me())).record;
  const tailored = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "定制简历 · 米哈游", job_id: job.id, body: TAILORED } }, me())).record;
  return { store, master, job, other, tailored };
}

describe("投递记下用的哪版简历", () => {
  it("改成已投递时记岗位定制版，没有定制版记最新主简历", async () => {
    const { store, master, job, other, tailored } = await seed();
    const a = (await saveRecord(store, { type: "job", id: job.id, data: { status: "applied" } }, me())).record;
    expect(a.applied_resume_id).toBe(tailored.id);
    const b = (await saveRecord(store, { type: "job", id: other.id, data: { status: "applied" } }, me())).record;
    expect(b.applied_resume_id).toBe(master.id);
  });

  it("用户或 Agent 指定的那份优先，不是简历就报错", async () => {
    const { store, master, job } = await seed();
    const a = (await saveRecord(store, { type: "job", id: job.id, data: { status: "applied", applied_resume_id: master.id } }, me())).record;
    expect(a.applied_resume_id).toBe(master.id);
    const note = (await saveRecord(store, { type: "doc", data: { kind: "note", title: "笔记", body: "x" } }, me())).record;
    await expect(saveRecord(store, { type: "job", id: job.id, data: { applied_resume_id: note.id } }, me())).rejects.toThrow(/简历/);
  });

  it("后面再改状态不覆盖已记下的版本；新建就是已投递的不猜", async () => {
    const { store, master, job, tailored } = await seed();
    await saveRecord(store, { type: "job", id: job.id, data: { status: "applied" } }, me());
    await saveRecord(store, { type: "doc", id: tailored.id, data: { title: "定制简历 · 米哈游 v2" } }, me());
    const later = (await saveRecord(store, { type: "job", id: job.id, data: { status: "interview" } }, agent())).record;
    expect(later.applied_resume_id).toBe(tailored.id);
    const fromMail = (await saveRecord(store, { type: "job", data: { company: "莉莉丝", title: "运营", status: "applied" } }, agent())).record;
    expect(fromMail.applied_resume_id).toBeUndefined();
    expect(master.id).toBeLessThan(tailored.id);
  });

  it("Career Vault 导出再导入到新库，岗位仍指向同一份简历", async () => {
    const { store, job } = await seed();
    await saveRecord(store, { type: "job", id: job.id, data: { status: "applied" } }, me());
    const { files } = await exportVaultFromStore(store, { now: "2026-12-15T10:00:00+08:00", vaultId: "vault_sop" });
    const jobFile = files.find((file) => file.content.includes("Agent 策略运营") && file.content.includes("type: job"))!;
    expect(jobFile.content).toMatch(/applied_resume_uid: /);
    expect(jobFile.content).not.toMatch(/applied_resume_id/);

    const fresh = new MemoryCoreStore();
    await saveRecord(fresh, { type: "doc", data: { kind: "note", title: "占位，让 id 错开", body: "x" } }, me());
    const report = await importVault(fresh, files, me());
    expect(report.errors).toEqual([]);
    const imported = (await fresh.all("job")).find((row) => row.title === "Agent 策略运营")!;
    const linked = await fresh.get("doc", imported.applied_resume_id as number);
    expect(linked?.title).toBe("定制简历 · 米哈游");

    const again = await importVault(fresh, (await exportVaultFromStore(fresh, { now: "2026-12-15T10:05:00+08:00", vaultId: "vault_sop" })).files, me());
    expect(again.errors).toEqual([]);
    expect((await fresh.get("job", imported.id))?.applied_resume_id).toBe(linked?.id);
  });
});

describe("面试准备从简历里出深挖题", () => {
  it("挑数字、主导 / 负责、术语的说法，跳过教育和流水账", () => {
    const questions = resumeProbeQuestions(TAILORED);
    const claims = questions.map((q) => q.claim);
    expect(claims).toContain("构建基于 LLM-as-a-Judge 的 Agent 评测体系，Skill 调用成功率提升 30%");
    expect(questions.find((q) => q.claim.includes("30%"))?.kind).toBe("number");
    expect(questions.find((q) => q.claim.includes("新手引导"))?.kind).toBe("ownership");
    expect(questions.find((q) => q.claim.includes("200+"))?.kind).toBe("number");
    expect(questions.find((q) => q.claim.includes("RAG"))?.question).toMatch(/RAG/);
    expect(claims.some((c) => c.includes("华东师范") || c.includes("会议纪要"))).toBe(false);
    expect(questions.length).toBeLessThanOrEqual(5);
  });

  it("prepare_interview 用投递时记下的那份简历出题", async () => {
    const { store, master, job } = await seed();
    let plan = await buildInterviewPrepPlan(store, job.id);
    expect(plan.resume_questions.some((q) => q.claim.includes("30%"))).toBe(true);
    expect(plan.next).toMatch(/resume_questions/);

    await saveRecord(store, { type: "job", id: job.id, data: { status: "applied", applied_resume_id: master.id } }, me());
    plan = await buildInterviewPrepPlan(store, job.id);
    expect(plan.resume_doc_id).toBe(master.id);
    expect(plan.resume_questions.some((q) => q.claim.includes("30%"))).toBe(false);
  });

  it("没有简历时不出题", async () => {
    const store = new MemoryCoreStore();
    const job = (await saveRecord(store, { type: "job", data: { company: "A", title: "B" } }, me())).record;
    const plan = await buildInterviewPrepPlan(store, job.id);
    expect(plan.resume_questions).toEqual([]);
    expect(plan.resume_doc_id).toBeNull();
  });
});
