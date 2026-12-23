// 方案 B ③「从断点继续」：失败的一轮（模型 / 网络出错）能用 POST /runs/:id/resume 从持久化的 Agent Session 接着跑，
// 已经提交的写入不重放；cancelled（用户主动停止）仍然不能恢复。

import { saveRecord, type CoreContext } from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { createAgentSeam, type AgentSeam } from "./helpers/agent-seam";

const USER_CTX: CoreContext = { actor: "你", now: "2026-12-03T12:00:00", today: "2026-12-03" };

const seams: AgentSeam[] = [];
afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

describe("POST /api/agent/runtime/runs/:id/resume on a failed run", () => {
  it("failed → 从断点继续：不重放已提交的写入，接着给出回答", async () => {
    const seam = createAgentSeam();
    seams.push(seam);
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "字节", title: "前端", status: "saved" } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "w1", name: "save", args: { type: "job", id: job.id, data: { notes: "先记一笔" } } }] },
      { text: "第一轮写完了。" },
    );
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "给字节前端记一笔", initial_permission_mode: "edit" });
    expect(first.status).toBe(200);
    const runId = first.body.run.id as string;
    const changesBefore = (await seam.store.changes(50)).length;

    // 模拟这一轮在写入之后因为模型出错而失败。
    const run = (await seam.agentRuns.getRun(runId))!;
    await seam.agentRuns.putRun({ ...run, status: "failed", failure_reason: "模型服务暂时不可用" });

    seam.pushTurns({ text: "从断点接着做完了。" });
    const resumed = await seam.call("POST", `/api/agent/runtime/runs/${runId}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.assistant_message).toBe("从断点接着做完了。");
    expect(resumed.body.run.id).toBe(runId);
    expect((await seam.store.changes(50)).length).toBe(changesBefore);
    const lastPrompt = JSON.stringify(seam.seen.at(-1)?.messages.at(-1));
    expect(lastPrompt).toContain("给字节前端记一笔");
  });

  it("cancelled（用户主动停止）仍然不能恢复", async () => {
    const seam = createAgentSeam();
    seams.push(seam);
    seam.pushTurns({ text: "好。" });
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "随便聊聊" });
    const runId = first.body.run.id as string;
    const run = (await seam.agentRuns.getRun(runId))!;
    await seam.agentRuns.putRun({ ...run, status: "cancelled" });
    const resumed = await seam.call("POST", `/api/agent/runtime/runs/${runId}/resume`);
    expect(resumed.status).toBe(400);
  });
});
