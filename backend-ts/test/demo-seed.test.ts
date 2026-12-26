// 【DEMO / 合成数据】演示数据装载脚本：只写临时目录，装入张测试和演示种子线索，演示标记不省略。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { listBankQuestions, listReviews } from "@offeru/core";

import { checkDemoDir, seedDemo } from "../scripts/demo-seed";
import { SqliteCoreStore } from "../src/store";

describe("demo:seed", () => {
  it("只接受临时目录；拒绝真实数据目录和默认目录", () => {
    expect(() => checkDemoDir(undefined)).toThrow(/临时目录/);
    expect(() => checkDemoDir("/workspace/work/offeru-user/data")).toThrow(/拒绝/);
    expect(() => checkDemoDir(join(tmpdir(), "offeru-user-copy"))).toThrow(/真实用户/);
    expect(() => checkDemoDir("backend-ts/.data")).toThrow(/拒绝/);
    expect(checkDemoDir(join(tmpdir(), "offeru-demo-x"))).toBe(join(tmpdir(), "offeru-demo-x"));
  });

  it("装入张测试 + 旁支线索；全部带 demo 标记；不是空目录又没标记就拒绝；--force 可重装", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "offeru-demo-")), "data");
    const out = await seedDemo(dir);
    expect(out).toMatchObject({ demo: true, synthetic: true, persona: "张测试", model: { provider: "demo-mock", mock: true } });
    expect(out.jobs.map((j: any) => j.key)).toEqual(["stale", "old_only", "evidence_gap"]);
    for (const job of out.jobs) {
      expect(job.demo).toBe(true);
      expect(job.verification).toBe("unverified");
      expect(job.label.startsWith("【演示】")).toBe(true);
    }
    expect(out.jobs.find((j: any) => j.key === "stale").lead_status).toBe("stale");
    expect(out.jobs.find((j: any) => j.key === "old_only").lead_status).toBe("needs_review");
    expect(out.next.text).toContain("演示种子");
    expect(JSON.parse(readFileSync(join(dir, ".offeru-demo"), "utf8")).demo).toBe(true);
    const store = new SqliteCoreStore(join(dir, "offeru.db"));
    try {
      expect((await store.first("profile"))?.name).toBe("张测试");
      expect((await store.all("memory")).every((m) => m.confirmed === true)).toBe(true);
      const docs = await store.all("doc");
      const experienceDoc = docs.find((doc) => doc.kind === "note" && doc.topic === "interview_experience");
      expect(experienceDoc).toBeTruthy();
      expect(Array.isArray(experienceDoc!.bank_questions)).toBe(true);
      expect((experienceDoc!.bank_questions as unknown[]).length).toBeGreaterThanOrEqual(3);
      const reviewDoc = docs.find((doc) => doc.kind === "review");
      expect(reviewDoc).toBeTruthy();
      expect(reviewDoc!.outcome).toBe("passed");
      const bank = await listBankQuestions(store, { company: "阿里巴巴（演示种子）" });
      expect(bank.length).toBeGreaterThanOrEqual(3);
      expect((await listReviews(store)).items.some((item) => item.outcome === "passed")).toBe(true);
    } finally {
      store.close();
    }
    await expect(seedDemo(dir)).rejects.toThrow(/--force/);
    const again = await seedDemo(dir, { force: true, leads: ["ali_demo"] });
    expect(again.jobs.map((j: any) => j.key)).toEqual(["ali_demo"]);
    expect(again.next).toBeNull();

    const other = mkdtempSync(join(tmpdir(), "offeru-demo-"));
    mkdirSync(join(other, "x"));
    writeFileSync(join(other, "x", "keep.txt"), "real");
    await expect(seedDemo(join(other, "x"))).rejects.toThrow(/不是空目录/);
  });
});
