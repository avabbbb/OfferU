import { describe, expect, it } from "vitest";

import type { DailyTriageReportView, ProactiveSnapshot } from "@/lib/api";
import type { Overview } from "@/lib/core";
import { buildTodayQueue } from "./useTodayActions";

const BASE_OVERVIEW: Overview = {
  today: "2026-12-24",
  stage: "preparing",
  next_step: { title: "存一个岗位", why: "开始吧", link: "/jobs" },
  todos: { overdue: [], today: [], week: [], later: [], undated: [] },
  jobs: { saved: 2, ready: 0, applied: 0, test: 0, interview: 0, offer: 0, rejected: 0, closed: 0 },
  recent_changes: [],
};

describe("A12: buildTodayQueue deduplication by (job_id, normalized_action_family)", () => {
  it("collapses duplicate customize-resume rows for the same job keeping the richer tailor_job row", () => {
    const proactive = {
      actions: [
        {
          id: "tailor_top_job:7",
          kind: "tailor_top_job",
          priority: "normal",
          title: "为「米哈游 · AI 生态工具链研发实习生」定制简历",
          reason: "匹配度 91 分，还没有该岗位专属的定制简历",
          button_label: "定制简历",
          prompt: "请为岗位 #7 定制简历",
          route: "/jobs/7",
          job_id: 7,
        },
      ],
      insights: [],
    } as unknown as ProactiveSnapshot;

    const triage = {
      focus_today: [
        {
          job_id: 7,
          label: "米哈游 · AI 生态工具链研发实习生",
          triage_score: 91,
          matched_signals: ["KV 前缀缓存", "评测体系"],
        },
      ],
    } as unknown as DailyTriageReportView;

    const queue = buildTodayQueue(BASE_OVERVIEW, proactive, triage);
    expect(queue).toHaveLength(1);
    expect(queue[0].id).toBe("triage:7");
    expect(queue[0].kind).toBe("tailor_job");
    expect(queue[0].reason).toContain("KV 前缀缓存");
  });

  it("keeps the higher-priority urgent action or insight when sharing (job_id, tailor_resume)", () => {
    const proactive = {
      actions: [
        {
          id: "tailor_urgent:7",
          kind: "tailor_top_job",
          priority: "urgent",
          title: "为「米哈游 · AI 生态工具链研发实习生」定制简历",
          reason: "截止时间就在今晚",
          button_label: "立即定制",
          prompt: "立即定制",
          route: "/jobs/7",
          job_id: 7,
        },
      ],
      insights: [],
    } as unknown as ProactiveSnapshot;

    const triage = {
      focus_today: [
        { job_id: 7, label: "米哈游 · AI 生态工具链研发实习生", triage_score: 91, matched_signals: ["Go"] },
      ],
    } as unknown as DailyTriageReportView;

    const queue = buildTodayQueue(BASE_OVERVIEW, proactive, triage);
    expect(queue).toHaveLength(1);
    expect(queue[0].id).toBe("tailor_urgent:7");
    expect(queue[0].reason).toBe("截止时间就在今晚");
  });

  it("does not collapse customize-resume rows for different jobs or different action families for the same job", () => {
    const proactive = {
      actions: [
        {
          id: "tailor_top_job:7",
          kind: "tailor_top_job",
          priority: "normal",
          title: "为「米哈游 · AI 生态」定制简历",
          reason: "匹配度 91",
          button_label: "定制简历",
          prompt: "定制 7",
          route: "/jobs/7",
          job_id: 7,
        },
        {
          id: "stale_application:7",
          kind: "stale_application",
          priority: "normal",
          title: "跟进「米哈游 · AI 生态」投递进度",
          reason: "已投递超过 7 天",
          button_label: "起草跟进",
          prompt: "跟进 7",
          route: "/jobs/7",
          job_id: 7,
        },
      ],
      insights: [],
    } as unknown as ProactiveSnapshot;

    const triage = {
      focus_today: [
        { job_id: 8, label: "小红书 · 服务端实习", triage_score: 82, matched_signals: ["Go"] },
      ],
    } as unknown as DailyTriageReportView;

    const queue = buildTodayQueue(BASE_OVERVIEW, proactive, triage);
    expect(queue.map((item) => item.id)).toEqual(["tailor_top_job:7", "stale_application:7", "triage:8"]);
  });
});
