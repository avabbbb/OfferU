// tailor_resume_grounded 写出来的简历必须保持档案里经历的真实结构。
// 回归（BYOA eval 2026-12-03）：之前所有要点都挂在一条「<目标公司> · <目标岗位> · 证据约束定制要点」下，
// 节标题里的「实习」又把它判成 internship，导出的 PDF 看起来像在目标公司实习过；教育经历也丢了。
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, saveRecord, todayIso, type ReasoningEngine } from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import type { SuperAgentService } from "../src/routes/companion/super-agent";

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});

function fakeSuperAgent(responder: (prompt: string) => string): SuperAgentService {
  const engine: ReasoningEngine = {
    origin: "external_agent",
    name: "agy",
    model: "test",
    async complete(req) {
      return { text: responder(`${req.systemPrompt}\n${req.userPrompt}`), executor: "agy", origin: "external_agent", model: "test", tokens_used: 1, duration_ms: 1 };
    },
  };
  return {
    listExecutors: () => [{ id: "agy", name: "agy", executable: "agy", available: true, headless_supported: true }],
    engine: () => engine,
  };
}

describe("grounded tailoring keeps the profile's real resume structure", () => {
  it("never titles an item with the target job, keeps education, and drops bullets with no memory behind them", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };
    await saveRecord(store, { type: "profile", data: { name: "张测试", email: "zhangtest@example.com" } }, ctx);
    await saveRecord(store, { type: "memory", data: { kind: "education", title: "北京测试大学 · 信息管理与信息系统 · 本科", body: "GPA 3.6/4.0", start: "2023-09", end: "2027-06", mode: "全日制" } }, ctx);
    const intern = await saveRecord(store, { type: "memory", data: { kind: "experience", title: "某测试电商公司 · 运营实习生", body: "- 参与 3 次大促活动执行\n- 用 Excel 整理每周销售数据", start: "2025-07", end: "2025-10", mode: "实习" } }, ctx);
    const project = await saveRecord(store, { type: "memory", data: { kind: "project", title: "校园二手交易小程序", body: "- 访谈 20 名同学，输出需求文档", start: "2024-03", end: "2024-06" } }, ctx);
    const job = await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "产品经理实习生", status: "saved", jd: "参与抖音电商需求分析、竞品调研、PRD撰写。有电商运营实习经验优先。" } }, ctx);

    const superAgent = fakeSuperAgent((prompt) => {
      if (prompt.includes("岗位情报与职级对标")) {
        return JSON.stringify({ common_ground: [{ skill: "需求分析", evidence_note: "S1" }], role_delta: [], senior_benchmark: [], evidence_gaps: [], capability_matrix: [] });
      }
      return JSON.stringify({
        quadrant_mapping: [
          { requirement: "有电商运营实习经验优先", quadrant: "full_match", matched_memory_ids: [intern.record.id], authentic_phrasing: "电商运营实习", scoped_bullet: "参与 3 次大促活动执行，整理每周销售数据" },
          { requirement: "需求分析", quadrant: "partial_match", matched_memory_ids: [project.record.id], authentic_phrasing: "需求调研", scoped_bullet: "访谈 20 名同学完成需求调研，输出需求文档" },
        ],
        tailored_bullets: [
          "参与 3 次大促活动执行，整理每周销售数据",
          "访谈 20 名同学完成需求调研，输出需求文档",
          "独立搭建电商数据看板",
        ],
        socratic_asks: [],
      });
    });

    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent });
    const res = await app.request(`/api/agent/jobs/${job.record.id}/tailor-grounded`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(200);
    const out = await res.json() as { resume_doc_id?: number };
    expect(out.resume_doc_id).toBeGreaterThan(0);
    const doc = await store.get("doc", out.resume_doc_id!);
    const resume = doc?.resume as { sections: Array<{ type: string; items: Array<{ title: string; subtitle: string; date: string; bullets: string[] }> }> };

    const items = resume.sections.flatMap((s) => s.items.map((i) => ({ ...i, type: s.type })));
    // 1. 没有任何条目以目标公司 / 目标岗位为标题。
    for (const item of items) {
      expect(`${item.title} ${item.subtitle}`).not.toContain("字节跳动");
      expect(`${item.title} ${item.subtitle}`).not.toContain("产品经理实习生");
    }
    // 2. 要点挂回各自的真实经历，经历标题、时间来自档案。
    const internItem = items.find((i) => i.title.includes("某测试电商公司"));
    expect(internItem?.type).toBe("internship");
    expect(internItem?.date).toContain("2025-07");
    expect(internItem?.bullets).toEqual(["参与 3 次大促活动执行，整理每周销售数据"]);
    const projectItem = items.find((i) => i.title.includes("校园二手交易小程序"));
    expect(projectItem?.type).toBe("project");
    expect(projectItem?.bullets).toEqual(["访谈 20 名同学完成需求调研，输出需求文档"]);
    // 3. 教育经历保留。
    expect(items.some((i) => i.type === "education" && i.title.includes("北京测试大学"))).toBe(true);
    // 4. 没有档案出处的要点不进简历正文。
    expect(JSON.stringify(resume)).not.toContain("独立搭建电商数据看板");
  });
});
