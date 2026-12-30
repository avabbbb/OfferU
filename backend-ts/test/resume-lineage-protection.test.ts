// Module E Wave 1 Part E-2: 原版主简历血缘保护（lineage lock）。
// 原版主简历（未挂岗位、非派生副本）只能由用户本人 / full 权限 / 用户确认卡覆盖；
// 投递简历（applied_resume_id）按同岗 → 原版主简历 → 未挂岗副本选择，显式跨岗默认 400。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_TOOL_SPECS,
  CoreError,
  isOriginalMasterResume,
  saveRecord,
  type CoreContext,
} from "@offeru/core";

import { createMcpHttpHandler } from "../src/mcpHttp";
import { createAgentSeam, createGate, type AgentSeam } from "./helpers/agent-seam";

const USER_CTX: CoreContext = { actor: "你", now: "2026-12-20T12:00:00", today: "2026-12-20" };
const AGENT_CTX: CoreContext = { actor: "助手", now: "2026-12-20T12:00:00", today: "2026-12-20" };
const NOW = "Sun 2026-12-20 8:00 AM HKT (UTC+08:00)";

const seams: AgentSeam[] = [];
afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

async function seedMaster(seam: AgentSeam, title = "主简历", body = "原版") {
  return (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title, body } }, USER_CTX)).record;
}

describe("原版主简历判定与写入闸门", () => {
  it("isOriginalMasterResume excludes job resumes and derived copies; internal options stay out of schemas", async () => {
    const seam = openSeam();
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "字节", title: "后端" } }, USER_CTX)).record;
    const master = await seedMaster(seam);
    const tailored = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", job_id: job.id, title: "字节定制", body: "# 定制" } }, USER_CTX)).record;
    const clone = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "主简历精修副本", body: "# 副本", source_resume_id: master.id, origin: "tailored_copy" },
    }, USER_CTX)).record;

    expect(isOriginalMasterResume(master)).toBe(true);
    expect(isOriginalMasterResume(tailored)).toBe(false);
    expect(isOriginalMasterResume(clone)).toBe(false);
    expect(isOriginalMasterResume(null)).toBe(false);
    for (const spec of ALL_TOOL_SPECS) expect(JSON.stringify(spec)).not.toContain("allowMasterResumeOverwrite");
  });

  it("raw Agent save gets 403 forbidden while the internal host option and non-original docs are allowed", async () => {
    const seam = openSeam();
    const master = await seedMaster(seam);
    const clone = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "主简历副本", body: "# 副本", source_resume_id: master.id, origin: "tailored_copy" },
    }, USER_CTX)).record;
    const payload = { type: "doc", id: master.id, data: { body: "被覆盖" } };

    // Raw Agent over HTTP (no approval / full host context) → 403 forbidden.
    const raw = await seam.app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-offeru-actor": encodeURIComponent("助手") },
      body: JSON.stringify(payload),
    });
    expect(raw.status).toBe(403);
    expect(await raw.json()).toMatchObject({ code: "forbidden" });
    expect(String((await seam.store.get("doc", master.id))?.body)).toContain("原版");

    // The internal host-only option allows the same write (full permission / approved card).
    const allowed = await saveRecord(seam.store, payload, AGENT_CTX, { allowMasterResumeOverwrite: true });
    expect(String(allowed.record.body)).toContain("被覆盖");

    // Derived master copy is not an original master resume, so the Agent may update it normally.
    await expect(saveRecord(seam.store, { type: "doc", id: clone.id, data: { title: "副本改名" } }, AGENT_CTX)).resolves.toBeTruthy();
  });

  it("MCP tools/call save on the original master returns isError and leaves the record untouched", async () => {
    const seam = openSeam();
    const master = await seedMaster(seam);
    const handler = createMcpHttpHandler(seam.store);
    const server = createServer((req, res) => {
      void handler.handle(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/mcp`;
    try {
      const initRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const sessionId = initRes.headers.get("mcp-session-id")!;
      const listRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listed = await listRes.json() as { result: { tools: unknown[] } };
      expect(JSON.stringify(listed.result.tools)).not.toContain("allowMasterResumeOverwrite");

      const callRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "save", arguments: { type: "doc", id: master.id, data: { body: "MCP 覆盖" } } },
        }),
      });
      const called = await callRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(called.result.isError).toBe(true);
      expect(called.result.content[0].text).toContain("原版主简历");
      expect(String((await seam.store.get("doc", master.id))?.body)).toContain("原版");
      expect(String((await seam.store.get("doc", master.id))?.body)).not.toContain("MCP 覆盖");
    } finally {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Agent 审批卡与权限切换", () => {
  it("edit approval card holds the master overwrite; allow passes the internal option through", async () => {
    const seam = openSeam();
    const master = await seedMaster(seam);
    seam.pushTurns(
      { calls: [{ id: "c_master", name: "save", args: { type: "doc", id: master.id, data: { body: "卡片确认版" } } }] },
      { text: "主简历已更新。" },
    );
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "改主简历", initial_permission_mode: "edit" });
    expect(first.status).toBe(200);
    expect(first.body.input_request).toMatchObject({
      kind: "approval",
      approval: [expect.objectContaining({ tool_call_id: "c_master", rule: "main_resume" })],
    });
    expect(String((await seam.store.get("doc", master.id))?.body)).toContain("原版");

    const answered = await seam.call("POST", `/api/agent/runtime/runs/${first.body.run.id}/input-requests/${first.body.input_request.request_id}/answer`, {
      answer_id: "allow_master",
      decisions: { c_master: "allow" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation.assistant_message).toBe("主简历已更新。");
    expect(String((await seam.store.get("doc", master.id))?.body)).toContain("卡片确认版");
  });

  it("permission switch edit → full mid-run: the next master overwrite runs directly without a card", async () => {
    const seam = openSeam();
    const master = await seedMaster(seam);
    await seam.agentRuns.putConversation({ id: "conv_e2_up", title: "conv_e2_up", created_at: NOW, updated_at: NOW, messages: [] });
    const gate = createGate();
    seam.pushTurns(
      { gate, calls: [{ id: "u1", name: "save", args: { type: "doc", id: master.id, data: { body: "切到 full 后写入" } } }] },
      { text: "完全权限已写入。" },
    );
    const pending = seam.call("POST", "/api/agent/runtime/runs", {
      message: "改主简历",
      conversation_id: "conv_e2_up",
      initial_permission_mode: "edit",
    });
    await gate.waitEntered();
    const switched = await seam.call("PUT", "/api/agent/conversations/conv_e2_up/permission-mode", { permission_mode: "full" });
    expect(switched.status).toBe(200);
    gate.open();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.input_request).toBeNull();
    expect(res.body.assistant_message).toBe("完全权限已写入。");
    expect(String((await seam.store.get("doc", master.id))?.body)).toContain("切到 full 后写入");
  });

  it("permission switch full → edit mid-run: the next master overwrite raises an approval card and deny keeps it untouched", async () => {
    const seam = openSeam();
    const master = await seedMaster(seam);
    await seam.agentRuns.putConversation({ id: "conv_e2_down", title: "conv_e2_down", created_at: NOW, updated_at: NOW, messages: [] });
    const gate = createGate();
    seam.pushTurns(
      { gate, calls: [{ id: "d1", name: "save", args: { type: "doc", id: master.id, data: { body: "降级后禁止直写" } } }] },
      { text: "已按卡片结果处理。" },
    );
    const pending = seam.call("POST", "/api/agent/runtime/runs", {
      message: "改主简历",
      conversation_id: "conv_e2_down",
      initial_permission_mode: "full",
    });
    await gate.waitEntered();
    const switched = await seam.call("PUT", "/api/agent/conversations/conv_e2_down/permission-mode", { permission_mode: "edit" });
    expect(switched.status).toBe(200);
    gate.open();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.input_request).toMatchObject({
      kind: "approval",
      approval: [expect.objectContaining({ tool_call_id: "d1", rule: "main_resume" })],
    });
    expect(String((await seam.store.get("doc", master.id))?.body)).not.toContain("降级后禁止直写");

    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "deny_master",
      decisions: { d1: "deny" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation.assistant_message).toBe("已按卡片结果处理。");
    expect(String((await seam.store.get("doc", master.id))?.body)).not.toContain("降级后禁止直写");
  });
});

describe("applied_resume_id 血缘与跨岗校验", () => {
  it("user-created applied job picks the original master, Agent never guesses, updates prefer same-job → original master → fallback", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 原版" } }, USER_CTX)).record;
    const clone = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "主简历精修副本", body: "# 副本", source_resume_id: master.id, origin: "tailored_copy" },
    }, USER_CTX)).record;
    const jobA = (await saveRecord(seam.store, { type: "job", data: { company: "甲", title: "前端" } }, USER_CTX)).record;
    const jobB = (await saveRecord(seam.store, { type: "job", data: { company: "乙", title: "后端" } }, USER_CTX)).record;
    const tailoredA = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", job_id: jobA.id, title: "甲定制", body: "# 甲" } }, USER_CTX)).record;

    // User creates an already-applied job: original master wins over the newer clone / job copies.
    const userNew = (await saveRecord(seam.store, { type: "job", data: { company: "丙", title: "运营", status: "applied" } }, USER_CTX)).record;
    expect(userNew.applied_resume_id).toBe(master.id);
    // Agent creates an already-applied job: never auto-guesses (resume-sop-loop.test.ts:61-62).
    const agentNew = (await saveRecord(seam.store, { type: "job", data: { company: "丁", title: "产品", status: "applied" } }, AGENT_CTX)).record;
    expect(agentNew.applied_resume_id).toBeUndefined();

    // Updating to applied: same-job tailored resume first.
    const appliedA = (await saveRecord(seam.store, { type: "job", id: jobA.id, data: { status: "applied" } }, USER_CTX)).record;
    expect(appliedA.applied_resume_id).toBe(tailoredA.id);
    // No same-job resume: original master beats the newer derived clone.
    const appliedB = (await saveRecord(seam.store, { type: "job", id: jobB.id, data: { status: "applied" } }, USER_CTX)).record;
    expect(appliedB.applied_resume_id).toBe(master.id);
    expect(clone.id).toBeGreaterThan(master.id);
    expect(appliedB.applied_resume_id).not.toBe(clone.id);

    // Fallback when no original master exists: newest unbound resume copy still used.
    const fallbackSeam = openSeam();
    const onlyClone = (await saveRecord(fallbackSeam.store, {
      type: "doc",
      data: { kind: "resume", title: "旧主简历副本", body: "# 旧", source_resume_id: 99, origin: "tailored_copy" },
    }, USER_CTX)).record;
    const jobF = (await saveRecord(fallbackSeam.store, { type: "job", data: { company: "戊", title: "测试" } }, USER_CTX)).record;
    const appliedF = (await saveRecord(fallbackSeam.store, { type: "job", id: jobF.id, data: { status: "applied" } }, USER_CTX)).record;
    expect(appliedF.applied_resume_id).toBe(onlyClone.id);
    // Creating an already-applied job also falls back to the unassigned copy when no original master exists.
    const createdF = (await saveRecord(fallbackSeam.store, { type: "job", data: { company: "己", title: "测试", status: "applied" } }, USER_CTX)).record;
    expect(createdF.applied_resume_id).toBe(onlyClone.id);
  });

  it("explicit cross-job applied_resume_id returns 400 invalid over HTTP; same-job and vault restore are allowed", async () => {
    const seam = openSeam();
    await seedMaster(seam);
    const jobA = (await saveRecord(seam.store, { type: "job", data: { company: "甲", title: "前端" } }, USER_CTX)).record;
    const jobB = (await saveRecord(seam.store, { type: "job", data: { company: "乙", title: "后端" } }, USER_CTX)).record;
    const tailoredA = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", job_id: jobA.id, title: "甲定制", body: "# 甲" } }, USER_CTX)).record;

    const cross = await seam.app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "job", id: jobB.id, data: { applied_resume_id: tailoredA.id } }),
    });
    expect(cross.status).toBe(400);
    expect(await cross.json()).toMatchObject({ code: "invalid" });
    expect((await seam.store.get("job", jobB.id))?.applied_resume_id).toBeUndefined();

    const sameJob = await seam.app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "job", id: jobA.id, data: { applied_resume_id: tailoredA.id } }),
    });
    expect(sameJob.status).toBe(200);

    // Explicit cross-job on a new job is rejected the same way.
    await expect(saveRecord(seam.store, {
      type: "job",
      data: { company: "丙", title: "设计", status: "applied", applied_resume_id: tailoredA.id },
    }, USER_CTX)).rejects.toMatchObject({ code: "invalid" });
    await expect(saveRecord(seam.store, {
      type: "job",
      data: { company: "丁", title: "设计", status: "applied", applied_resume_id: tailoredA.id },
    }, USER_CTX)).rejects.toBeInstanceOf(CoreError);

    // Internal vault-restore path opts in with allowCrossJobResume and does not auto-guess on new imports.
    const restored = await saveRecord(seam.store, {
      type: "job",
      id: jobB.id,
      data: { applied_resume_id: tailoredA.id },
    }, USER_CTX, { allowCrossJobResume: true });
    expect(restored.record.applied_resume_id).toBe(tailoredA.id);
    const imported = await saveRecord(seam.store, {
      type: "job",
      data: { company: "戊", title: "导入岗位", status: "applied" },
    }, USER_CTX, { allowCrossJobResume: true });
    expect(imported.record.applied_resume_id).toBeUndefined();
  });
});
