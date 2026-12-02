import { describe, expect, it } from "vitest";
import { USER_ACTOR, buildGroundedResumeDiff, candidateText, officialKind, saveRecord, sourceFact } from "@offeru/core";
import { openStore } from "../src/store";

describe("Live web BYOA dogfood fixes (2026-12-02)", () => {
  it("recognizes official company portals with composite company titles and expanded allowlist", () => {
    expect(officialKind("https://jobs.bytedance.com/experienced/position/123", "字节跳动 · 火山引擎 / 飞书")).toBe("own");
    expect(officialKind("https://jobs.mihoyo.com/apply/mihoyo/456", "米哈游（miHoYo）")).toBe("own");
    expect(officialKind("https://www.anthropic.com/careers/jobs/1", "Anthropic")).toBe("own");
    // Unrelated company must still NOT pass another company's domain check
    expect(officialKind("https://jobs.mihoyo.com/apply/1", "其他公司")).toBe("");

    const [label, where] = sourceFact({
      company: "米哈游（miHoYo）",
      url: "https://jobs.mihoyo.com/apply/mihoyo/456",
    });
    expect(label).toBe("official");
    expect(where).toContain("jobs.mihoyo.com");
  });

  it("preserves long ~550-char work experience without cutting mid-clause in candidateText", () => {
    const longBody = [
      "- 主导政企 AIGC 产品 0→1，针对人物一致性与镜头控制沉淀 2 套多模型生产 SOP，将交付周期由 1.5 个月缩至 2 周。",
      "- 从 0 到 1 负责 Agent 无限画布产品，将一线 Know-how 抽象为 Skill 与多模型适配能力，推动需求定义到研发落地。",
      "- 负责企业 AI Agent 架构支撑，支撑全市四千万金额规模 Token 业务生态，协同完成模型路由排障与政企项目验收闭环。",
    ].join("\n");
    const out = candidateText({ school: "测试大学", major: "软件工程" }, [{ kind: "experience", title: "测试公司 · FDE", body: longBody }]);
    expect(out).toContain("四千万金额规模 Token 业务生态");
    expect(out).toContain("政企项目验收闭环");
  });

  it("extracts only the single best-matching concise clause from multi-bullet memories in buildGroundedResumeDiff", async () => {
    const store = openStore(":memory:");
    try {
      const ctx = { actor: USER_ACTOR, now: "2026-12-02T10:00:00Z", today: "2026-12-02" };
      await saveRecord(store, {
        type: "memory",
        data: {
          kind: "experience",
          title: "某科技公司 · AI 产品架构",
          confirmed: true,
          body: [
            "- 方向一：负责政企数字人多模型生产 SOP，交付周期从 1.5 个月缩短至 2 周。",
            "- 方向二：搭建 Agent 工具网关与上下文缓存优化，P95 首字延迟下降 42%，Token 开销节省 78%。",
            "- 方向三：主持技术宣讲与客户选型培训 12 场，推动数百万元续费合作。",
          ].join("\n"),
        },
      }, ctx);

      const job = await saveRecord(store, {
        type: "job",
        data: {
          company: "示例科技",
          title: "AI Agent 架构工程师",
          jd: "负责 AI Agent 工具链编排、上下文压缩与 KV 缓存优化，压降首字延迟与 Token 成本。",
        },
      }, ctx);

      const doc = await saveRecord(store, {
        type: "doc",
        data: {
          kind: "resume",
          title: "测试简历",
          job_id: job.record.id,
          resume: {
            version: 1,
            basics: { name: "测试候选人", target: "AI Agent 架构工程师", contacts: [] },
            sections: [
              {
                id: "sec_work",
                type: "work",
                title: "工作经历",
                hidden: false,
                items: [
                  {
                    id: "work_1",
                    title: "某科技公司 · AI 产品架构",
                    subtitle: "核心研发",
                    date: "2025.07 - 至今",
                    location: "深圳",
                    bullets: ["参与了部分 Agent 工具网关与上下文缓存开发，负责日常接口维护。"],
                    text: "",
                  },
                ],
              },
            ],
          },
        },
      }, ctx);

      const diff = await buildGroundedResumeDiff(store, { docId: doc.record.id, jobId: job.record.id });
      expect(diff.hunks.length).toBeGreaterThan(0);
      const firstAfter = diff.hunks[0].after_text;
      // Must pick ONLY the matching Agent/KV-cache clause — NOT dump all 3 bullets with newlines!
      expect(firstAfter).not.toContain("\n");
      expect(firstAfter).toContain("42%");
      expect(firstAfter).not.toContain("宣讲与客户选型培训 12 场");
    } finally {
      store.close();
    }
  });
});
