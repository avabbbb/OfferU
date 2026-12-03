import { describe, expect, it } from "vitest";
import {
  applyGroundedResumeDiff,
  buildGroundedResumeDiff,
  buildInterviewPrepPlan,
  checkStyle,
  CORE_RULES,
  renderResumeHtml,
  resolveStyle,
  saveRecord,
  templateCss,
  USER_ACTOR,
} from "@offeru/core";

import { normalizePdfExtractedText } from "../src/routes/companion/pdfjs";
import { SqliteCoreStore } from "../src/store";

describe("Resume Studio v5.0: PDF normalization, Notion Flat-Tag template, media/link controls & grounded diff", () => {
  it("normalizes Kangxi Radicals and broken CJK spaces from Notion/macOS PDFs while preserving English spaces", () => {
    const raw = [
      "个 ⼈ ⽹ 站： www.avabbbb.com",
      "⽶ 哈游《绝区零》官 ⽅ 约稿创作者，Prompt Cache 命中率 92.9%，Top 1% Poster。",
      "珠三 ⻆ 央企 AI 研发中 ⼼ ｜ ⼯ 作经历",
    ].join("\n");
    const clean = normalizePdfExtractedText(raw);
    expect(clean).toContain("个人网站");
    expect(clean).toContain("米哈游《绝区零》官方约稿创作者");
    expect(clean).toContain("珠三角央企 AI 研发中心");
    expect(clean).toContain("工作经历");
    expect(clean).toContain("Prompt Cache");
    expect(clean).toContain("Top 1% Poster");
    expect(clean).not.toMatch(/[\u2E80-\u2FDF]/);
  });

  it("renders the new `notion` Flat-Tag template with pill links, left logo, triangle bullets & custom media controls", () => {
    const style = resolveStyle({
      template: "notion",
      logo: "scnu.png",
      logoPosition: "left",
      logoHeight: 15,
      photo: true,
      photoShape: "circle",
      photoWidth: 26,
      linkStyle: "pill",
    });
    expect(() => checkStyle(style)).not.toThrow();
    expect(templateCss("notion")).toContain("▸");
    expect(templateCss("notion")).toContain("#edf4ff");

    const html = renderResumeHtml(
      {
        version: 1,
        basics: {
          name: "林沐",
          target: "AI Agent 运营",
          contacts: [{ label: "作品集", value: "[个人主页 ↗](https://example.com)" }],
        },
        sections: [
          {
            id: "w",
            type: "work",
            title: "工作经历",
            hidden: false,
            items: [
              {
                id: "w1",
                title: "示例公司",
                subtitle: "AI 负责人 [产品主页 ↗](https://example.com/p)",
                date: "2025.07 - 至今",
                location: "",
                bullets: ["**评测闭环**：首字等待缩短 **17%**。"],
                text: "",
              },
            ],
          },
        ],
      },
      style,
      { logo: "data:image/png;base64,AA==", photo: "data:image/png;base64,AA==" },
    );
    expect(html).toContain("t-notion");
    expect(html).toContain("ou-logo-left");
    expect(html).toContain("ou-photo-circle");
    expect(html).toContain("ou-link-pill");
    expect(html).toContain("height: 15mm");
    expect(html).toContain("width: 26mm");
    expect(html).toContain('<a href="https://example.com/p">产品主页 ↗</a>');
  });

  it("avoids robotic engineering prefixes on quantified ops bullets and keeps interview self_intro_points on sentence boundaries", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const ctx = { actor: USER_ACTOR, now: "2026-12-02T12:00:00Z", today: "2026-12-02" };
      await saveRecord(store, {
        type: "memory",
        data: {
          kind: "project",
          title: "社区运营与评测",
          body: "与官方创作者生态长期合作，小红书累计 4400+ 粉丝与 6 万+ 获赞，多次获得最高档位奖项。另外整理了 20 条玩家常见战斗机制评测样例并持续迭代。",
          confirmed: true,
        },
      }, ctx);
      const job = await saveRecord(store, {
        type: "job",
        data: {
          company: "米哈游",
          title: "Agent 策略运营（绝区零）",
          jd: "负责绝区零社区生态洞察、知识库维护、Bad Case 评测与防 OOC 策略运营。",
          status: "saved",
        },
      }, ctx);
      const doc = await saveRecord(store, {
        type: "doc",
        data: {
          kind: "resume",
          title: "社招简历",
          resume: {
            version: 1,
            basics: { name: "林沐", target: "Agent 策略运营", contacts: [] },
            sections: [
              {
                id: "work",
                type: "work",
                title: "工作经历",
                hidden: false,
                items: [
                  {
                    id: "w1",
                    title: "内容生态",
                    subtitle: "运营",
                    date: "2026.02 - 至今",
                    location: "",
                    bullets: [
                      "**标准化 SOP 与提效**：沉淀三套 SOP，将商业视频交付周期从 **60 天压缩至 4 天**。",
                      "参与了部分社区运营赋能工作，协助维护玩家问答。",
                    ],
                    text: "",
                  },
                ],
              },
            ],
          },
        },
      }, ctx);

      const diff = await buildGroundedResumeDiff(store, { docId: doc.record.id, jobId: job.record.id });
      for (const h of diff.hunks) {
        expect(h.after_text).not.toContain("围绕「上下文压缩与 KV 缓存优化」落地：");
      }
      // First bullet is already clean, structured, and quantified -> skipped; second bullet had weak fluff -> rewritten cleanly!
      expect(diff.hunks.some((h) => h.bullet_index === 0)).toBe(false);
      expect(diff.hunks.some((h) => h.bullet_index === 1)).toBe(true);

      const prep = await buildInterviewPrepPlan(store, job.record.id);
      expect(prep.self_intro_points.length).toBeGreaterThan(0);
      expect(prep.self_intro_points[0].endsWith("。") || prep.self_intro_points[0].endsWith("…")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("protects original imported master resumes: CORE_RULES mandates verbatim preservation and applyGroundedResumeDiff clones into a job copy instead of mutating master", async () => {
    expect(CORE_RULES).toContain("原样保留");
    expect(CORE_RULES).toContain("另存岗位定制副本");

    const store = new SqliteCoreStore(":memory:");
    try {
      const ctx = { actor: USER_ACTOR, now: "2026-12-03T00:25:00Z", today: "2026-12-03" };
      const job = await saveRecord(store, {
        type: "job",
        data: {
          company: "米哈游",
          title: "Agent 策略运营",
          jd: "负责玩家社区洞察与 Agent 防 OOC 评测。",
          status: "saved",
        },
      }, ctx);

      const originalResume = {
        version: 1,
        basics: { name: "林沐", target: "Agent 运营", contacts: [] },
        sections: [
          {
            id: "work",
            type: "work",
            title: "工作经历",
            hidden: false,
            items: [
              {
                id: "w1",
                title: "内容生态",
                subtitle: "运营",
                date: "2026.01 - 至今",
                location: "",
                bullets: ["原版导入的第一句原话，未经确认绝不被原地覆盖。"],
                text: "",
              },
            ],
          },
        ],
      };

      const master = await saveRecord(store, {
        type: "doc",
        data: {
          kind: "resume",
          title: "导入的原版简历",
          resume: originalResume,
          style: { template: "notion", logoPosition: "left", linkStyle: "pill" },
        },
      }, ctx);

      const applied = await applyGroundedResumeDiff(
        store,
        {
          docId: master.record.id,
          jobId: job.record.id,
          preserveOriginal: true,
          edits: [
            {
              section_id: "work",
              item_id: "w1",
              bullet_index: 0,
              after_text: "针对岗位另存副本里的定制改写句子。",
            },
          ],
        },
        ctx,
      );

      expect(applied.cloned).toBe(true);
      expect(applied.source_doc_id).toBe(master.record.id);
      expect(applied.doc_id).not.toBe(master.record.id);

      // Original imported master resume MUST remain 100% verbatim untouched!
      const masterAfter = await store.get("doc", master.record.id);
      expect(masterAfter?.resume).toEqual(originalResume);

      // Cloned job copy gets the edit AND preserves the master's Notion style
      const clonedDoc = await store.get("doc", applied.doc_id);
      expect(clonedDoc?.job_id).toBe(job.record.id);
      expect(clonedDoc?.style).toEqual({ template: "notion", logoPosition: "left", linkStyle: "pill" });
      expect((clonedDoc?.resume as typeof originalResume).sections[0].items[0].bullets[0]).toBe(
        "针对岗位另存副本里的定制改写句子。",
      );
    } finally {
      store.close();
    }
  });
});
