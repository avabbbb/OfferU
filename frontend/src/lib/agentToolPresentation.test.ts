import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TOOL_BRIEFS, buildStaticPromptPrefix } from "@offeru/core";

import { extractOutputPanels, formatToolStep, presentAgentToolCall } from "./agentToolPresentation";
import type { ToolExecutionState } from "./embeddedAgentStream";
import { ToolExecutionList } from "@/components/workbench/EmbeddedAgentStreamView";

afterEach(() => {
  cleanup();
});

describe("agentToolPresentation (Hark live timeline & interactive panels)", () => {
  it("formats human-readable Chinese step labels with argument and result details", () => {
    expect(formatToolStep("search", { query: "Agent Harness" }, "running")).toEqual({
      title: "正在检索档案与记录：Agent Harness",
      detail: undefined,
    });
    expect(formatToolStep("search", { query: "Agent Harness" }, "done", { items: [{ id: 1 }, { id: 2 }] })).toEqual({
      title: "已检索档案与记录：Agent Harness",
      detail: "命中 2 条",
    });
    expect(formatToolStep("save", { type: "job", data: { company: "飞书", title: "AI 产品" } }, "done", { change_id: 12 })).toEqual({
      title: "已保存岗位：AI 产品",
      detail: "改动 #12 · 可撤销",
    });
  });

  it("extracts structured job, event, doc, pending memory, and change panels from tool results", () => {
    const executions: ToolExecutionState[] = [
      {
        id: "t1",
        toolName: "evaluate_jobs",
        status: "done",
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              results: [{ job_id: 9, company: "飞书", title: "Agent 产品", score: 88, status: "saved", reasons: ["有 AgentOS 落地经验"] }],
            }),
          }],
        },
      },
      {
        id: "t2",
        toolName: "save",
        status: "done",
        result: {
          record: { id: 15, type: "event", title: "飞书一面", kind: "interview", at: "2026-11-28T15:00", url: "https://vc.feishu.cn/j/123", done: false, job_id: 9 },
          change_id: 21,
        },
      },
      {
        id: "t3",
        toolName: "save",
        status: "done",
        result: {
          record: { id: 16, type: "memory", kind: "project", title: "开源 PR 合入", confirmed: false },
          change_id: 22,
        },
      },
      {
        id: "t4",
        toolName: "tailor_resume",
        status: "done",
        result: { doc_id: 30, title: "飞书定制简历", job_id: 9 },
      },
    ];

    const panels = extractOutputPanels(executions);
    expect(panels.jobs).toEqual([{ id: 9, company: "飞书", title: "Agent 产品", status: "saved", score: 88, reason: "有 AgentOS 落地经验" }]);
    expect(panels.events[0]).toMatchObject({ id: 15, title: "飞书一面", url: "https://vc.feishu.cn/j/123", done: false });
    expect(panels.docs[0]).toEqual({ id: 30, title: "飞书定制简历", kind: "resume", jobId: 9 });
    expect(panels.pendingMemories).toEqual([{ id: 16, title: "开源 PR 合入", kind: "project", confirmed: false }]);
    expect(panels.changes.map((item) => item.changeId)).toEqual([21, 22]);
  });
});

describe("agentToolPresentation · 定制技能标注", () => {
  it("结果里带 skills_used 就在步骤说明后标出技能名和版本；evaluate_jobs 按岗位汇总", () => {
    expect(formatToolStep("tailor_resume", {}, "done", { doc_id: 9, skills_used: [{ id: 1, name: "PM 简历撰写", version: "2", reason: "通用" }] })).toEqual({
      title: "已完成简历定制",
      detail: "定制简历 #9 · 技能：PM 简历撰写 v2",
    });
    expect(formatToolStep("evaluate_jobs", {}, "done", { items: [{ id: 1, skills_used: [{ name: "字节跳动面经", version: "1.1" }] }, { id: 2 }] }).detail).toBe("技能：字节跳动面经 v1.1");
    expect(formatToolStep("tailor_resume", {}, "running").detail).toBeUndefined();
  });
});

describe("A10 · human-readable tool labels & browser upload prompt", () => {
  it("never leaks tool_manual, 字段见, schema docs, or raw snake_case for known or unknown tools", () => {
    const cases: Array<[string, unknown, unknown]> = [
      ["list", { type: "job" }, { items: [] }],
      ["list", { type: "inbox_sync_state" }, { items: [] }],
      ["get", { type: "memory", id: 3 }, { record: { id: 3 } }],
      ["get", { type: "internal_meta_row", id: 7 }, { record: { id: 7 } }],
      ["tailor_resume_grounded", { job_id: 2 }, { ok: true }],
      ["tool_manual", { names: ["list"] }, { manuals: [] }],
      ["some_internal_tool_v9", {}, { ok: true }],
      ["列出一类记录（长文本截断，全文用 get）。字段见 tool_manual。", { type: "job" }, { items: [] }],
    ];
    for (const [name, args, result] of cases) {
      for (const status of ["running", "done"] as const) {
        const step = formatToolStep(name, args, status, result);
        expect(step.title, `${name}:${status}`).not.toContain("tool_manual");
        expect(step.title, `${name}:${status}`).not.toContain("字段见");
        expect(step.title, `${name}:${status}`).not.toContain("some_internal_tool_v9");
        expect(step.title, `${name}:${status}`).not.toContain("inbox_sync_state");
        expect(step.title, `${name}:${status}`).not.toContain("internal_meta_row");
      }
      const presented = presentAgentToolCall({ tool: name, args: args as Record<string, unknown>, result });
      expect(presented ?? "").not.toContain("tool_manual");
      expect(presented ?? "").not.toContain("字段见");
      expect(presented ?? "").not.toContain("some_internal_tool_v9");
    }
    expect(formatToolStep("some_internal_tool_v9", {}, "running").title).toBe("正在执行辅助步骤");
    expect(formatToolStep("some_internal_tool_v9", {}, "done").title).toBe("已完成辅助步骤");
  });

  it("maps every tool registered in TOOL_BRIEFS to a Chinese label instead of raw snake_case", () => {
    for (const toolName of Object.keys(TOOL_BRIEFS)) {
      const running = formatToolStep(toolName, {}, "running");
      const done = formatToolStep(toolName, {}, "done");
      expect(running.title, `running ${toolName}`).not.toBe(toolName);
      expect(done.title, `done ${toolName}`).not.toBe(toolName);
      expect(running.title, `running ${toolName}`).not.toContain("tool_manual");
      expect(done.title, `done ${toolName}`).not.toContain("字段见");
    }
  });

  it("prefers tool.operation over leaked description in ToolExecutionList", () => {
    const executions: Record<string, ToolExecutionState> = {
      c1: {
        id: "c1",
        toolName: "列出一类记录（长文本截断，全文用 get）。字段见 tool_manual。",
        operation: "list",
        args: { type: "job" },
        status: "done",
        result: { items: [{ id: 1 }] },
        startedAt: 1000,
        endedAt: 2000,
      },
    };
    const { container } = render(createElement(ToolExecutionList, { executions, live: true }));
    expect(container.textContent).not.toContain("tool_manual");
    expect(container.textContent).not.toContain("字段见");
    expect(screen.getAllByText(/已读取岗位/).length).toBeGreaterThan(0);
  });

  it("instructs browser runtime Agent to use 导入旧简历 or upload attachments instead of local disk paths", () => {
    const explicitBrowser = buildStaticPromptPrefix(["overview", "read_file", "find_files"], 12, "edit", "browser");
    expect(explicitBrowser).toContain("导入旧简历");
    expect(explicitBrowser).toMatch(/附件/);
    expect(explicitBrowser).toMatch(/本机|本地.*路径/);

    const inferredBrowser = buildStaticPromptPrefix(["overview", "read_file"], 12, "edit");
    expect(inferredBrowser).toContain("导入旧简历");
    expect(inferredBrowser).toMatch(/附件/);

    const nodePrompt = buildStaticPromptPrefix(["overview", "read_file", "find_files"], 12, "edit", "node");
    expect(nodePrompt).not.toContain("当前运行在浏览器网页版");
  });
});
