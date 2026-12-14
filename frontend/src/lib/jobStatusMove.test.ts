// 轨道 B：看板「添加记录」对着真实 core 跑（W1-6）；拖到终态先确认（W1-3）；「今天」里同一批改动算一件（W2-2）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCoreStore } from "@offeru/sync";
import { deleteRecord, saveRecord, undoChange } from "@offeru/core";

const store = { current: new MemoryCoreStore() };
const ctx = { actor: "你", now: "2026-12-14T09:00:00", today: "2026-12-14" };
vi.mock("@/lib/core", async (orig) => ({
  ...(await orig<typeof import("@/lib/core")>()),
  write: async (name: string, args: Record<string, unknown>) => {
    if (name === "save") return saveRecord(store.current, args, ctx);
    if (name === "delete") return deleteRecord(store.current, args, ctx);
    if (name === "undo") return undoChange(store.current, args, ctx);
    throw new Error(name);
  },
}));

const { createJob } = await import("@/components/today/JobBoard");
const { groupChanges, userDeletions } = await import("@/components/today/AgentDoneList");
const { moveJobStatus, terminalMovePrompt } = await import("@/lib/jobStatusMove");

beforeEach(() => { store.current = new MemoryCoreStore(); });

describe("看板「⊕ 添加记录」", () => {
  it("真实 core 上能建出记录（之前 100% 报「岗位至少要有 company 或 title」）", async () => {
    const record = await createJob({ status: "ready" });
    expect(record).toMatchObject({ title: "未命名岗位", status: "ready" });
    expect((await store.current.all("job")).length).toBe(1);
  });
});

describe("拖到终态列", () => {
  it("先确认；取消就不写，确认后可撤销", async () => {
    const job = await createJob({ company: "美团", title: "算法" });
    expect(terminalMovePrompt(job, "applied")).toBeNull();
    expect(terminalMovePrompt(job, "rejected")).toMatch(/隐藏/);
    expect(await moveJobStatus(job, "rejected", () => false)).toBeNull();
    expect((await store.current.get("job", job.id))?.status).toBe("saved");
    const moved = await moveJobStatus(job, "rejected", () => true);
    expect((await store.current.get("job", job.id))?.status).toBe("rejected");
    await undoChange(store.current, { change_id: moved!.change_id }, ctx);
    expect((await store.current.get("job", job.id))?.status).toBe("saved");
  });
});

describe("今天页的撤销列表", () => {
  it("删岗连带的事项算一件，显示删岗那条；你本人的删除也列出来", async () => {
    const job = await createJob({ company: "A", title: "B" });
    await saveRecord(store.current, { type: "event", data: { kind: "todo", title: "x", job_id: job.id } }, ctx);
    await deleteRecord(store.current, { type: "job", id: job.id }, ctx);
    const rows = (await store.current.changes(10)).map((r) => ({
      id: r.id, at: r.at, actor: r.actor, summary: r.summary, undone_at: r.undone_at, type: r.type,
      deleted: r.after === null, ...(r.op ? { batch: r.op } : {}),
    }));
    const groups = groupChanges(userDeletions(rows, new Date("2026-12-14T10:00:00")));
    expect(groups).toHaveLength(1);
    expect(groups[0].lead.summary).toMatch(/^删除岗位「A · B」（连同 1 件事项）/);
    expect(groups[0].count).toBe(2);
  });
});
