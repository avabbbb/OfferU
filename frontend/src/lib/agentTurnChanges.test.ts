import { describe, expect, it } from "vitest";
import type { ToolExecutionState } from "./embeddedAgentStream";
import { extractTurnChanges, retryPlanFor, summarizeTurnChanges } from "./agentTurnChanges";

const exec = (id: string, toolName: string, args: unknown, result: unknown, status: ToolExecutionState["status"] = "done"): ToolExecutionState => ({
  id, toolName, args, result, status,
});

describe("extractTurnChanges（本轮改动回执）", () => {
  it("列出写入：类型 + 对象 + 简短 diff 计数，读类工具不算", () => {
    const changes = extractTurnChanges([
      exec("1", "search", { query: "前端" }, { items: [] }),
      exec("2", "save", { type: "job", id: 7, data: { status: "applied", notes: "x" } },
        { record: { id: 7, type: "job", company: "字节", title: "前端" }, change_id: 11, existed: true }),
      exec("3", "save", { type: "event", data: { title: "一面", at: "2026-12-30", kind: "interview" } },
        { record: { id: 3, type: "event", title: "一面" }, change_id: 12, existed: false }),
      exec("4", "add_job", { text: "jd" }, { job: { id: 9, company: "腾讯", title: "后端" }, change_ids: [13, 14] }),
      exec("5", "delete", { type: "doc", id: 4 }, { change_id: 15 }),
    ]);
    expect(changes.writes.map((item) => item.changeIds)).toEqual([[11], [12], [13, 14], [15]]);
    expect(changes.writes[0]).toMatchObject({ typeLabel: "岗位", name: "字节 · 前端", diff: "改 2 个字段", undoable: true });
    expect(changes.writes[1]).toMatchObject({ typeLabel: "日程", name: "一面", diff: "新建 · 3 个字段" });
    expect(changes.writes[2]).toMatchObject({ typeLabel: "岗位", name: "腾讯 · 后端", diff: "2 处改动" });
    expect(changes.writes[3]).toMatchObject({ typeLabel: "文档", diff: "删除" });
    expect(changes.outbound).toEqual([]);
    expect(summarizeTurnChanges(changes)).toBe("本轮改了 4 处：岗位 ×2、日程 1、文档 1");
  });

  it("外发类单独列出、不可撤销；Agent 自己调的 undo 不给再撤销", () => {
    const changes = extractTurnChanges([
      exec("1", "send_email", { to: "hr@x.com" }, { ok: true, sent: true, subject: "感谢信" }),
      exec("2", "undo", { change_id: 3 }, { undone: 3, change_id: 20 }),
    ]);
    expect(changes.outbound).toEqual([{ id: "1", label: "发送邮件：感谢信" }]);
    expect(changes.writes).toHaveLength(1);
    expect(changes.writes[0].undoable).toBe(false);
    expect(summarizeTurnChanges(changes)).toContain("外发 1 项（不可撤销）");
  });

  it("出错的工具不算写入；无写入时摘要为空", () => {
    const changes = extractTurnChanges([
      { ...exec("1", "save", { type: "job", data: {} }, { error: "bad", change_id: 5 }, "error"), isError: true },
    ]);
    expect(changes.writes).toEqual([]);
    expect(summarizeTurnChanges(changes)).toBe("");
  });
});

describe("retryPlanFor（出错后能不能整轮重试）", () => {
  it("没有写入、没有外发、没有半截写类工具 → 整轮重试", () => {
    expect(retryPlanFor([exec("1", "search", { query: "x" }, { items: [] }), exec("2", "web_search", { query: "y" }, undefined, "running")]))
      .toEqual({ kind: "retry" });
  });

  it("已有写入 → 不给整轮重试，可以先撤销再重试", () => {
    const plan = retryPlanFor([exec("1", "save", { type: "job", data: { a: 1 } }, { record: { id: 1, type: "job" }, change_id: 2 })]);
    expect(plan).toMatchObject({ kind: "guarded", writes: 1, outbound: 0, canUndoThenRetry: true });
  });

  it("有外发 → 不给整轮重试，也不能撤销后重试", () => {
    const plan = retryPlanFor([exec("1", "send_email", {}, { sent: true })]);
    expect(plan).toMatchObject({ kind: "guarded", outbound: 1, canUndoThenRetry: false });
  });

  it("写类工具跑到一半就失败（结果未知）→ 按有改动处理", () => {
    const plan = retryPlanFor([exec("1", "save", { type: "job", data: {} }, undefined, "running")]);
    expect(plan).toMatchObject({ kind: "guarded", uncertain: 1, canUndoThenRetry: false });
  });
});
